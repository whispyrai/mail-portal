import { test } from "node:test";
import assert from "node:assert/strict";
import { draftContext, makeDraft, NothingToAnswer, writerExamples } from "./drafts.ts";
import { arabicSentSignOff } from "./draft-format.ts";
import { GPT_OSS, QWEN } from "./model-rates.ts";
import { draftInput, fixture, mailboxId, storedMail, thread } from "./writing-fixture.test.ts";

const sent = { id: "sent", sender: "teammate@our-company.example", authored: true, folderId: "sent", body: "I sent my proposal.", recipient: thread[0]!.sender, subject: "Demo", date: "2026-01-03T00:00:00Z" };
const writes = (body: string) => "PLAN:\n- Answer the concrete request.\nREPLY:\n" + body;
const input = { ...draftInput, thread };

test("the thread view distinguishes staff and correspondent and gives the latest ask in full", () => {
	const message = { ...thread[0]!, body: "سؤال ".repeat(600), attachmentNames: ["Creative brief.pdf"] };
	const view = draftContext({ ...input, thread: [sent, message], threadMailboxId: "team@our-company.example" });
	assert.match(view.authoritative, /\[1\] US \|/);
	assert.match(view.authoritative, /\[2\] THEM \|/);
	assert.ok(view.authoritative.includes(message.body));
	assert.match(view.authoritative, /LANGUAGE: Arabic/);
	assert.match(view.authoritative, /Attached files: \["Creative brief.pdf"\]/);
});

test("a recent outbound is an addendum and becomes a nudge at two days", () => {
	const conversation = { ...input, thread: [...thread, sent] };
	assert.equal(draftContext({ ...conversation, now: Date.parse("2026-01-04") }).moment, "addendum");
	assert.equal(draftContext({ ...conversation, now: Date.parse("2026-01-05") }).moment, "nudge");
	assert.doesNotMatch(draftContext({ ...conversation, now: Date.parse("2026-01-04") }).authoritative, /BUILDS ON/);
});

test("a nudge names our unanswered message so it builds on that ask", () => {
	const view = draftContext({ ...input, thread: [...thread, sent], now: Date.parse("2026-01-05") });
	const index = /\[(\d+)\] US \| [^\n]*\nSubject: Demo\nI sent my proposal\./.exec(view.authoritative)?.[1];
	assert.ok(index);
	assert.match(view.authoritative, new RegExp(`BUILDS ON: \\[${index}\\], our latest message`));
});

test("style examples prefer the correspondent, then the language, and exclude this thread", () => {
	const examples = [
		{ id: "1", subject: "", recipients: "other@example.com", body: "Could you send the deck?" },
		{ id: "2", subject: "", recipients: "other@example.com", body: "ممكن تبعتلي الملف الأسبوع ده؟" },
		{ id: "3", subject: "", recipients: thread[0]!.sender, body: "Do you have time on Monday?" },
		{ ...sent, recipients: thread[0]!.sender, body: "Don't reuse this thread’s content", threadId: input.request.conversationId },
	];
	assert.deepEqual(writerExamples({ ...input, examples }, thread[0]!.sender, "ممكن أعرف تفاصيل أكتر؟"), [examples[2]!.body, examples[1]!.body, examples[0]!.body]);
});

test("background generation caches a reply and strips the model signature", async () => {
	const f = fixture([writes("Could you send the agenda to {{contact email}}?\n\nBest,\nAlex")]);
	const base = { ...input, signature: "Best,\nAlex" };
	const warm = await makeDraft(f.env, { ...base, mode: "background", request: { ...base.request, automatic: true } });
	assert.equal(warm.text, "Hello,\n\nCould you send the agenda to [contact email]?");
	assert.deepEqual(warm.ownerBlanks, [{ start: 37, end: 52, label: "contact email" }]);
	assert.deepEqual(await makeDraft(f.env, { ...base, request: { ...base.request, automatic: true } }), warm);
	assert.equal(f.calls(), 1);
	assert.equal(f.database.prepare("SELECT count(*) AS n FROM ai_usage_events WHERE feature = 'writing_draft' AND state = 'completed'").get()?.n, 1);
});

test("AI output drops model closings and played-back signatures across languages", async () => {
	const suffixes = ["Best,", "Best, Rawan", "Best regards,\n\nRawan Elbadry\nCo-founder & Producer, Marquista",
		"مع خالص التحيات،\nروان البدري", "تحياتي، روان", "Cordialement,\nRawan"];
	for (const suffix of suffixes) {
		const f = fixture([writes("هل يمكن أن نناقش المشروع؟\n\n" + suffix)]);
		const draft = await makeDraft(f.env, { ...input, thread: [{ ...thread[0]!, body: "هل يمكن أن نناقش المشروع؟" }], signature: "Best regards,\nRawan Elbadry\nFounder & CEO, Marquista" });
		assert.equal(draft.text, "مرحباً،\n\nهل يمكن أن نناقش المشروع؟");
	}
});

test("a REPLY label alone on its line still reads as the reply", async () => {
	const f = fixture(["PLAN: Nudge on the offer.\nREPLY\nJust checking in on the idea.\n\nBest,\nAlex"]);
	assert.equal((await makeDraft(f.env, { ...input, signature: "Best,\nAlex" })).text, "Hello,\n\nJust checking in on the idea.");
});

test("AI output preserves sentences that start with thanks", async () => {
	const response = "Hi Alex,\n\nThanks, I can help.";
	const f = fixture([writes(response)]);
	assert.equal((await makeDraft(f.env, input)).text, "Hello,\n\nThanks, I can help.");
});

test("a configured mailbox's Arabic name can be a standalone sign-off", async () => {
	const response = "هل يمكننا تحديد موعد؟";
	const f = fixture([writes(response + "\n\nزياد")]);
	assert.equal((await makeDraft(f.env, { ...input, thread: [{ ...thread[0]!, body: response }], mailboxId: "zeyad@whispyrcrm.com", alreadyNeedsReply: true })).text, `مرحباً،\n\n${response}`);
});

test("FYI skips background drafts and gets a draft on click", async () => {
	const f = fixture([writes("Got it, thank you.")]);
	const fyi = { ...input, thread: [storedMail({ ...thread[0]!, body: "FYI the venue changed." })] };
	await assert.rejects(makeDraft(f.env, { ...fyi, request: { ...fyi.request, automatic: true } }), NothingToAnswer);
	assert.equal(f.calls(), 0);
	assert.equal((await makeDraft(f.env, fyi)).text, "Hello,\n\nGot it, thank you.");
});

test("an explicit reply instruction guides the draft", async () => {
	const f = fixture([writes("Got it, thank you.")]);
	const fyi = { ...input, thread: [storedMail({ ...thread[0]!, body: "FYI the venue changed." })] };
	assert.equal((await makeDraft(f.env, { ...fyi, request: { ...fyi.request, note: "Acknowledge the venue change." } })).text, "Hello,\n\nGot it, thank you.");
});

test("a Waiting follow-up never drafts over a newer inbound response", async () => {
	const f = fixture([]);
	await assert.rejects(makeDraft(f.env, { ...input, mailboxId, mode: "background", thread: [sent, ...thread], request: { kind: "follow-up", conversationId: "one" } }), NothingToAnswer);
	assert.equal(f.calls(), 0);
});

test("labelled plain-text output accepts bold headings", async () => {
	const f = fixture(["**PLAN:** Answer the request.\n\n**REPLY:** Could you send the agenda?"]);
	assert.equal((await makeDraft(f.env, input)).text, "Hello,\n\nCould you send the agenda?");
	assert.equal(f.database.prepare("SELECT count(*) AS n FROM ai_usage_events WHERE feature = 'writing_draft' AND state = 'completed'").get()?.n, 1);
});

test("AI labels accept title case", async () => {
	const f = fixture(["Plan: Answer the request.\n\nReply:\nCan you send the agenda?"]);
	assert.equal((await makeDraft(f.env, input)).text, "Hello,\n\nCan you send the agenda?");
});

test("a reply with a leading subject returns only the body", async () => {
	const text = "Could you send the agenda?";
	const f = fixture([`**SUBJECT:** Re: Demo\n\n${writes(text)}`]);
	const result = await makeDraft(f.env, input);
	assert.equal(result.text, `Hello,\n\n${text}`);
	assert.equal(result.subject, undefined);
	assert.equal(f.database.prepare("SELECT count(*) AS n FROM ai_usage_events WHERE feature = 'writing_draft' AND state = 'completed'").get()?.n, 1);
});

test("cancelling while the writer is running returns immediately", async () => {
	const f = fixture([writes("Could you send the agenda?")]);
	const controller = new AbortController();
	const deferred: Promise<unknown>[] = [];
	const run = f.env.AI.run.bind(f.env.AI);
	f.env.AI.run = (...args) => {
		controller.abort();
		return run(...args);
	};
	await assert.rejects(makeDraft(f.env, { ...input, signal: controller.signal, defer: (work) => deferred.push(work) }), { name: "AbortError" });
	await Promise.allSettled(deferred);
});

test("a broken partial stream is cleared and retried on a second model", async () => {
	const f = fixture([]);
	const calls: string[] = [];
	const previews: string[] = [];
	f.env.AI.run = async (model) => {
		calls.push(model);
		assert.ok(model === QWEN || model === GPT_OSS);
		const encoder = new TextEncoder();
		const frame = (value: string) => encoder.encode(`data: ${value}\n\n`);
		return new ReadableStream({
			start(controller) {
				controller.enqueue(frame(JSON.stringify({ choices: [{ delta: { reasoning_content: "private plan" } }] })));
				controller.enqueue(frame(JSON.stringify({ response: writes(model === QWEN ? "Partial draft" : "Thanks for sending the agenda.") })));
				if (model === GPT_OSS) controller.enqueue(frame("[DONE]"));
				controller.close();
			},
		});
	};
	const result = await makeDraft(f.env, { ...input, progress: async (text) => { previews.push(text); } });
	assert.deepEqual(calls, [QWEN, GPT_OSS]);
	assert.deepEqual(previews, ["Hello,\n\nPartial draft", "", "Hello,\n\nThanks for sending the agenda."]);
	assert.equal(result.text, previews.at(-1));
});

test("a support survey keeps the preceding substantive reply as the draft target", () => {
	const answer = { ...thread[0]!, body: "Your upcoming renewal will use your current card." };
	const feedback = storedMail({ ...answer, id: "survey", body: "Rate your conversation" });
	const context = draftContext({ ...input, thread: [answer, feedback], request: { ...input.request, messageId: feedback.id } });
	assert.equal(context.target?.id, answer.id);
	assert.match(context.authoritative, /Your upcoming renewal will use your current card/);
	assert.doesNotMatch(context.authoritative, /Rate your conversation/);
});

test("a customer reply to support speaks about the customer's own account", async () => {
	const question = { ...sent, body: "Which card will be charged at my renewal?" };
	const answer = { ...thread[0]!, sender: "support@billing.example", body: "The next renewal uses your current card." };
	const f = fixture([writes("Your next renewal will use your current card."), writes("Thanks for confirming my renewal will use the current card.")]);
	const result = await makeDraft(f.env, { ...input, thread: [question, answer] });
	assert.match(result.text, /confirming my renewal/);
	assert.equal(f.calls(), 2);
});

test("a survey after the answer keeps the acknowledgment from reopening the question", async () => {
	const question = { ...sent, body: "Which card will be charged at my renewal?" };
	const answer = { ...thread[0]!, sender: "support@billing.example", body: "The next renewal uses your current card." };
	const survey = storedMail({ ...answer, id: "survey", body: "Rate your conversation" });
	const f = fixture([writes("Please confirm which card will be charged at my renewal."), writes("Thanks for confirming my renewal will use the current card.")]);
	const result = await makeDraft(f.env, { ...input, thread: [question, answer, survey] });
	assert.match(result.text, /confirming my renewal/);
	assert.equal(f.calls(), 2);
});


test("an explicit English note overrides an Arabic message and the writer retries a language mismatch once", async () => {
	const f = fixture([writes("ممكن تبعت تفاصيل أكتر؟"), writes("Hello Sam,\n\nCould you send the **agenda**?\n\nWriter\nwriter@our-company.example")]);
	const result = await makeDraft(f.env, {
		...input,
		thread: [{ ...thread[0]!, senderName: "Sam Carter", body: "ممكن نناقش المشروع الأسبوع ده؟" }],
		examples: [{ id: "sample", body: "Hi Alex,\n\nCould you send the proposal?", recipients: "alex@other.example", subject: "Proposal" }],
		request: { ...input.request, note: "reply in English please" },
	});
	assert.equal(result.text, "Hi Sam,\n\nCould you send the agenda?");
	assert.equal(f.calls(), 2);
});

test("related replies stay separate from the target and company facts", () => {
	const ctx = draftContext({ ...input, related: [[{ ...thread[0]!, id: "elsewhere", body: "I answered this in the demo thread." }]] });
	assert.match(ctx.authoritative, /OTHER THREADS WITH THIS PERSON[\s\S]*I answered this in the demo thread\./u);
	assert.equal(ctx.target?.id, thread[0]!.id);
});


test("specific software claims without company or Sent evidence become owner blanks", async () => {
	const body = "It automatically merges the lead into the existing record. Would you like us to check?";
	const unverified = await makeDraft(fixture([writes(body)]).env, input);
	assert.equal(unverified.text, "Hello,\n\n[how duplicate leads are handled]. Would you like us to check?");
	const verified = await makeDraft(fixture([writes(body)]).env, {
		...input, sentAnswers: [{ subject: "Duplicate leads", excerpt: "The system merges the lead into the existing record." }],
	});
	assert.equal(verified.text, `Hello,\n\n${body}`);
});


test("Arabic drafts use the correspondent's signed name and retry an English blank", async () => {
	const f = fixture([writes("نقدر نشوف ده في الديمو: {{routing details}}."), writes("نقدر نشوف ده في الديمو: {{طريقة توزيع العملاء}}.")]);
	const arabic = { ...thread[0]!, senderName: "Ismail El Hammadi", body: "إزاي بيتوزع الليد؟\n\nتحياتي،\nإسماعيل الحمادي" };
	const draft = await makeDraft(f.env, { ...input, thread: [arabic] });
	assert.match(draft.text, /^أهلاً إسماعيل،/u);
	assert.equal(draft.ownerBlanks[0]?.label, "طريقة توزيع العملاء");
	assert.equal(f.calls(), 2);
	assert.equal(arabicSentSignOff([{ id: "sent", subject: "", recipients: "", body: "أقدر أكلمك بكرة.\n\nمع أطيب التحيات،\nزياد الشحيلي" }]),
		"مع أطيب التحيات،\nزياد الشحيلي");
});

test("an Arabic greeting the model writes with either tanween spelling gives way to ours", async () => {
	const arabic = { ...thread[0]!, senderName: "Sherif", body: "وصلتني الملفات؟\n\nتحياتي،\nشريف" };
	for (const greeting of ["مرحبًا شريف،", "أهلًا شريف،"]) {
		const draft = await makeDraft(fixture([writes(`${greeting}\n\nهل استلمت الملفات النهائية؟`)]).env, { ...input, thread: [arabic] });
		assert.equal(draft.text, "أهلاً شريف،\n\nهل استلمت الملفات النهائية؟");
	}
});

test("a repeated follow-up is retried once with the already-sent ask and actual timing", async () => {
	const outbound = { ...sent, body: "Can you confirm the best day for a walkthrough?", date: "2026-06-04T00:00:00Z" };
	const f = fixture([writes("Could you confirm the best day for a walkthrough?"), writes("Following up on last week’s email. If a brief call suits you, a quick yes is enough.")]);
	const draft = await makeDraft(f.env, { ...input, thread: [outbound], request: { kind: "follow-up", conversationId: "one" }, now: Date.parse("2026-12-04") });
	assert.equal(f.calls(), 2);
	assert.match(JSON.stringify(f.prompts[1]), /ALREADY SENT.*Can you confirm/);
	assert.match(draft.text, /our email from June 4/);
	assert.doesNotMatch(draft.text, /last week/);
});

test("an Arabic nudge that repeats the earlier question twice stays out of the composer", async () => {
	const ask = "ممكن تقولي الرينج اللي بتدور فيه عشان نبعتلك الاختيارات المناسبة؟";
	const repeat = writes("ممكن تقولي الرينج اللي بتدور فيه؟");
	const conditional = writes("أستاذ محمود، عايز نتأكد إن الرسالة وصلتك. لو تقدر تقولي الرينج التقريبي اللي بتدور فيه، هنبعتلك الاختيارات المتاحة فوراً.");
	const f = fixture([repeat, conditional]);
	await assert.rejects(makeDraft(f.env, { ...input, thread: [{ ...sent, body: ask }], request: { kind: "follow-up", conversationId: "one" } }), /fresh follow-up/);
	assert.equal(f.calls(), 2);
});


test("an Arabic budget follow-up can fall back to the company's published WhatsApp after two repeats", async () => {
	const ask = "ممكن تقولي الرينج اللي بتدور فيه عشان نبعتلك الاختيارات المناسبة؟";
	const repeat = writes("عشان نقدر نرشحلك شقق، محتاجين نعرف الرينج السعري اللي يناسبك.");
	const f = fixture([repeat, repeat]);
	const company = { ...input.company, facts: "WhatsApp at +20 10 3455 1333." };
	const draft = await makeDraft(f.env, { ...input, company, now: Date.parse("2026-01-05"),
		thread: [{ ...sent, body: ask }], request: { kind: "follow-up", conversationId: "one" } });
	assert.match(draft.text, /ميزانية الشقة.*واتساب.*\+20 10 3455 1333/u);
	assert.doesNotMatch(draft.text, /رينج/u);
	assert.equal(f.calls(), 2);
});

test("team addresses get a plain greeting while a named contact keeps the learned greeting", () => {
	const examples = [{ id: "sample", body: "Dear Alex,\n\nCould you send the proposal?", recipients: "alex@other.example", subject: "Proposal" }];
	for (const [senderName, sender, expected] of [
		["VendorOnboarding", "vendoronboarding@example.com", "Hello,"],
		["Upvote Network", "hello@upvote.network", "Hello,"],
		["NewBrand", "hello@newbrand.example", "Hello,"],
		["Layla at Example", "support@example.com", "Dear Layla,"],
		["Layla Mansour", "support@example.com", "Dear Layla,"],
		["", "sales@example.com", "Hello,"],
	] as const) {
		const view = draftContext({ ...input, examples, thread: [{ ...thread[0]!, sender, senderName }] });
		assert.equal(view.salutation, expected, senderName);
		assert.match(view.writing, /typical sent body: 5 words/u);
	}
	const company = { ...thread[0]!, senderName: "فريق الدعم", body: "ممكن تبعت تفاصيل المشروع؟" };
	assert.equal(draftContext({ ...input, thread: [company] }).salutation, "مرحباً،");
});

test("routing tests and informational launch notices are withheld before the writer", async () => {
	const f = fixture([]);
	for (const [subject, body] of [
		["Inbound test mailbox 1790000000", "Inbound routing test to mailbox@example.org."],
		["Your service.example access is ready", "You're off the waitlist. Get your API key. Unsubscribe."],
	]) {
		await assert.rejects(makeDraft(f.env, { ...input, thread: [storedMail({ ...thread[0]!, subject, body })], request: { ...input.request, automatic: true }, alreadyNeedsReply: true }), NothingToAnswer);
	}
	assert.equal(f.calls(), 0);
});

test("admin price facts take precedence when they retain the published price book", () => {
	const message = storedMail({ ...thread[0]!, subject: "Pricing for 15 seats", body: "Can you quote 15 seats?" });
	const context = draftContext({ ...input, thread: [message], company: {
		...input.company, facts: input.company.facts + " The approved Intelligence rate for this quote is 300 EGP.",
	} });
	assert.match(context.authoritative, /approved Intelligence rate for this quote is 300 EGP/);
	assert.doesNotMatch(context.authoritative, /CURRENT QUARTERLY QUOTE/);
	const defaults = draftContext({ ...input, thread: [message] });
	assert.match(defaults.authoritative, /CURRENT QUARTERLY QUOTE/);
});
