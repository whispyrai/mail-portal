import { test } from "node:test";
import assert from "node:assert/strict";
import { draftContext, makeDraft, NothingToAnswer, writerExamples } from "./drafts.ts";
import { draftInput, fixture, mailboxId, thread } from "./writing-fixture.test.ts";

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
	assert.equal(warm.text, "Could you send the agenda to [contact email]?");
	assert.deepEqual(warm.ownerBlanks, [{ start: 29, end: 44, label: "contact email" }]);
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
		assert.equal(draft.text, "هل يمكن أن نناقش المشروع؟");
	}
});

test("a REPLY label alone on its line still reads as the reply", async () => {
	const f = fixture(["PLAN: Nudge on the offer.\nREPLY\nJust checking in on the idea.\n\nBest,\nAlex"]);
	assert.equal((await makeDraft(f.env, { ...input, signature: "Best,\nAlex" })).text, "Just checking in on the idea.");
});

test("AI output preserves sentences that start with thanks", async () => {
	const response = "Hi Alex,\n\nThanks, I can help.";
	const f = fixture([writes(response)]);
	assert.equal((await makeDraft(f.env, input)).text, "Thanks, I can help.");
});

test("a configured mailbox's Arabic name can be a standalone sign-off", async () => {
	const response = "هل يمكننا تحديد موعد؟";
	const f = fixture([writes(response + "\n\nزياد")]);
	assert.equal((await makeDraft(f.env, { ...input, thread: [{ ...thread[0]!, body: response }], mailboxId: "zeyad@whispyrcrm.com", alreadyNeedsReply: true })).text, response);
});

test("FYI skips background generation and responds when directly requested", async () => {
	const f = fixture([writes("Got it, thank you.")]);
	const fyi = { ...input, thread: [{ ...thread[0]!, body: "FYI the venue changed." }] };
	await assert.rejects(makeDraft(f.env, { ...fyi, request: { ...fyi.request, automatic: true } }), NothingToAnswer);
	assert.equal(f.calls(), 0);
	assert.equal((await makeDraft(f.env, fyi)).text, "Got it, thank you.");
});

test("a Waiting follow-up never drafts over a newer inbound response", async () => {
	const f = fixture([]);
	await assert.rejects(makeDraft(f.env, { ...input, mailboxId, thread: [sent, ...thread], request: { kind: "follow-up", conversationId: "one" } }), NothingToAnswer);
	assert.equal(f.calls(), 0);
});

test("labelled plain-text output accepts bold headings", async () => {
	const f = fixture(["**PLAN:** Answer the request.\n\n**REPLY:** Could you send the agenda?"]);
	assert.equal((await makeDraft(f.env, input)).text, "Could you send the agenda?");
	assert.equal(f.database.prepare("SELECT count(*) AS n FROM ai_usage_events WHERE feature = 'writing_draft' AND state = 'completed'").get()?.n, 1);
});

test("AI labels accept title case", async () => {
	const f = fixture(["Plan: Answer the request.\n\nReply:\nCan you send the agenda?"]);
	assert.equal((await makeDraft(f.env, input)).text, "Can you send the agenda?");
});

test("a reply with a leading subject returns only the body", async () => {
	const text = "Could you send the agenda?";
	const f = fixture([`**SUBJECT:** Re: Demo\n\n${writes(text)}`]);
	const result = await makeDraft(f.env, input);
	assert.equal(result.text, text);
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
	assert.match(ctx.authoritative, /OTHER THREADS WITH THIS PERSON[\s\S]*I answered this in the demo thread\.[\s\S]*OUR FACTS/u);
	assert.equal(ctx.target?.id, thread[0]!.id);
});


test("specific software claims without company or Sent evidence become owner blanks", async () => {
	const body = "It automatically merges the lead into the existing record. Would you like us to check?";
	const unverified = await makeDraft(fixture([writes(body)]).env, input);
	assert.equal(unverified.text, "[how duplicate leads are handled]. Would you like us to check?");
	const verified = await makeDraft(fixture([writes(body)]).env, {
		...input, sentAnswers: [{ subject: "Duplicate leads", excerpt: "The system merges the lead into the existing record." }],
	});
	assert.equal(verified.text, body);
});
