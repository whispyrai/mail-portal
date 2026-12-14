import { test } from "node:test";
import assert from "node:assert/strict";
import { draftContext, makeDraft, NothingToAnswer, UnsupportedDraft, writerExamples } from "./drafts.ts";
import { renderDraftLines } from "./draft-lines.ts";
import type { Evidence } from "./evidence.ts";
import { addMessageEvidence, emptyLedger } from "../conversation-evidence.ts";
import { draftInput, fixture, mailboxId, thread } from "./writing-fixture.test.ts";

const thanks = { lines: [{ kind: "action", action: "thanks" }] };
const input = { ...draftInput, thread };
const sent = { id: "sent", sender: "teammate@our-company.example", authored: true, folderId: "sent", body: "I sent my proposal.", recipient: thread[0]!.sender, subject: "Demo", date: "2026-01-03T00:00:00Z" };

test("the pack records sides, attachments and the language of the answered message", () => {
	const message = { ...thread[0]!, body: "ممكن ترسل الملف؟", attachmentNames: ["Creative brief.pdf"] };
	const view = draftContext({ ...input, thread: [sent, message], threadMailboxId: "team@our-company.example" });
	assert.equal(view.pack.evidence.find(({ text }) => text === sent.body)?.side, "us");
	assert.equal(view.pack.evidence.find(({ text }) => text === message.body)?.side, "them");
	assert.equal(view.pack.evidence.find(({ text }) => text === "Creative brief.pdf")?.messageId, message.id);
	assert.equal(view.language, "Arabic");
});

test("a follow-up continues in the language of the message it follows up", () => {
	const theirs = { ...thread[0]!, body: "ممكن تبعتلي عرض السعر النهاردة؟ شكراً مقدماً. Thanks.", date: "2026-01-02T00:00:00Z" };
	const view = draftContext({ ...input, thread: [theirs, { ...sent, body: "Here is the signed order form we discussed." }],
		request: { kind: "follow-up", conversationId: "one" } });
	assert.equal(view.following, true);
	assert.equal(view.language, "English");
});

test("style examples prefer the correspondent, then the language, and exclude this thread", () => {
	const examples = [
		{ id: "1", subject: "", recipients: "other@example.com", body: "Could you send the deck?" },
		{ id: "2", subject: "", recipients: "other@example.com", body: "ممكن تبعتلي الملف الأسبوع ده؟" },
		{ id: "3", subject: "", recipients: thread[0]!.sender, body: "Do you have time on Monday?" },
		{ ...sent, recipients: thread[0]!.sender, threadId: input.request.conversationId },
	];
	assert.deepEqual(writerExamples({ ...input, examples }, thread[0]!.sender, "ممكن أعرف تفاصيل أكتر؟"), [examples[2]!.body, examples[1]!.body, examples[0]!.body]);
});

test("FYI is withheld in the background and drafts after an explicit press", async () => {
	const f = fixture([thanks]);
	const mail = { ...thread[0]!, body: "FYI the venue changed.", classification: { ...thread[0]!.classification!, label: "fyi" as const } };
	const base = { ...input, thread: [mail] };
	await assert.rejects(makeDraft(f.env, { ...base, mode: "background" as const }), NothingToAnswer);
	assert.equal(f.calls(), 0);
	assert.equal((await makeDraft(f.env, base)).text, "Hello,\n\nThanks for your email.");
});

test("a recent reply from the correspondent wins over a queued background follow-up", async () => {
	const f = fixture([]);
	await assert.rejects(makeDraft(f.env, { ...input, mailboxId, mode: "background", thread: [sent, ...thread],
		request: { kind: "follow-up", conversationId: "one" } }), NothingToAnswer);
	assert.equal(f.calls(), 0);
});

test("cancelling while the writer is running returns immediately", async () => {
	const f = fixture([]);
	const start = Promise.withResolvers<void>();
	f.env.AI.run = (() => { start.resolve(); return new Promise(() => {}); }) as typeof f.env.AI.run;
	const controller = new AbortController();
	const work = makeDraft(f.env, { ...input, signal: controller.signal });
	await start.promise;
	controller.abort();
	await assert.rejects(work, { name: "AbortError" });
});

test("an Arabic reply uses the person's name in Arabic and a company uses the generic greeting", () => {
	const body = "ممكن ترسل التفاصيل؟";
	const person = { ...thread[0]!, sender: "omar@example.com", senderName: "عمر حسن", body };
	assert.equal(draftContext({ ...input, thread: [person] }).salutation, "أهلاً عمر،");
	assert.equal(draftContext({ ...input, thread: [{ ...person, senderName: "Omar Hassan" }] }).salutation, "مرحباً،");
	const company = { ...person, sender: "support@example.com", senderName: "Support team" };
	assert.equal(draftContext({ ...input, thread: [company] }).salutation, "مرحباً،");
});

test("a request for per-seat pricing uses the price book and one owner time blank", async () => {
	const f = fixture([]);
	const price = { ...thread[0]!, body: "Our team is 15 people who would use it. What would pricing look like, and is a monthly plan possible?" };
	const result = await makeDraft(f.env, { ...input, thread: [price] });
	assert.match(result.text, /80 EGP per user per month, 3600 EGP total per quarter/u);
	assert.match(result.text, /235 EGP per user per month, 10575 EGP total per quarter/u);
	assert.deepEqual(result.ownerBlanks.map(({ label }) => label), ["two times that suit you"]);
	assert.equal(f.calls(), 0);
	const company = { ...input.company, rulesForFirstReplies: "Lead with a quick walkthrough. Offer two times the owner can choose." };
	const demo = await makeDraft(f.env, { ...input, company, thread: [price] });
	assert.match(demo.text, /walkthrough/u);
	assert.doesNotMatch(demo.text, /EGP/u);
	assert.equal(demo.ownerBlanks.length, 1);
});

test("a reply answers instead of handing the correspondent their own words back", async () => {
	const evidence: Evidence[] = [
		{ id: "1", kind: "body", messageId: "theirs", side: "them", text: "Can you send the deck by Thursday?" },
		{ id: "2", kind: "attachment", messageId: "theirs", side: "them", text: "Brief.pdf" },
		{ id: "3", kind: "ask", status: "open", messageId: "ours", side: "us", text: "Could you share your budget range?" },
		{ id: "4", kind: "company", text: "Setup takes two days." },
		{ id: "5", kind: "body", messageId: "ours", side: "us", text: "Thank you, really appreciate it." },
	];
	const claim = (id: string) => ({ kind: "claim", text: evidence.find((source) => source.id === id)!.text, cites: [id] });
	const options = { language: "English" as const, following: false, targetId: "theirs" };
	assert.deepEqual(renderDraftLines(["1", "2", "3", "4", "5"].map(claim), evidence, options).map(({ text }) => text), [
		"Thanks for sending the attachment.", "{{your answer}}", "Could you share your budget range?", "Setup takes two days.",
	]);
	assert.deepEqual(renderDraftLines([{ kind: "owner" }, { kind: "action", action: "thanks" }], evidence, options).map(({ text }) => text),
		["Thanks for your email.", "{{your answer}}"]);
	assert.equal(renderDraftLines([claim("1")], evidence, { ...options, bulk: true })[0]!.source, "owner");

	const f = fixture([{ lines: [{ kind: "action", action: "thanks" }] }]);
	await makeDraft(f.env, input);
	const pack = JSON.parse((f.prompts[0] as { messages: { content: string }[] }).messages.at(-1)!.content);
	assert.ok(pack.context.some(({ text }: Evidence) => text === thread[0]!.body));
	assert.ok(!pack.evidence.some(({ side, kind }: Evidence) => side === "them" && kind !== "attachment"));
});

test("the writer can leave a closed exchange alone, and clicking still writes an editable draft", async () => {
	const f = fixture([{ lines: [] }]);
	const automatic = { ...input, alreadyNeedsReply: true, mode: "background" as const };
	await assert.rejects(makeDraft(f.env, automatic), NothingToAnswer);
	assert.equal(await makeDraft(f.env, { ...automatic, cachedOnly: true }), null);
	assert.equal((await makeDraft(f.env, input)).text, "Hello,\n\nThanks for your email.\n[Reply about: Demo]");
	assert.equal(f.calls(), 1);
});

test("a model run that fails is a failure the writer can retry, never a ready draft", async () => {
	const f = fixture([]);
	await assert.rejects(makeDraft(f.env, input), { message: "Unexpected inference" });
	assert.equal(f.calls(), 0);
	const empty = fixture([{ lines: [] }]);
	await assert.rejects(makeDraft(empty.env, { ...input, request: { kind: "new", prompt: "Ask about the launch date." } }), UnsupportedDraft);
});

test("a dated follow-up request needs the owner's schedule", async () => {
	const f = fixture([]);
	const mail = { ...thread[0]!, body: "Thanks for the note. Could you get back to me on Thursday?" };
	const result = await makeDraft(f.env, { ...input, thread: [mail] });
	assert.match(result.text, /Thanks for the update/u);
	assert.doesNotMatch(result.text, /Thursday/u);
	assert.deepEqual(result.ownerBlanks.map(({ label }) => label), ["confirm when you can follow up"]);
	assert.equal(f.calls(), 0);
});

test("buyer's words cannot be used as a bulk opener", async () => {
	const source = { ...thread[0]!, body: "Thanks for your email." };
	const f = fixture([{ lines: [
		{ kind: "acknowledgement", text: source.body },
		{ kind: "pleasantry", text: "I thought this might be useful for your team." },
	] }]);
	const { writeOpeningLine } = await import("./opening-line.ts");
	assert.deepEqual(await writeOpeningLine(f.env, {
		mailboxId, actorUserId: input.actorUserId, recipient: { email: source.sender },
		examples: [], evidence: [source], company: input.company, shared: false,
		message: "Could your team use help with lead handoffs?",
	}), { line: "I thought this might be useful for your team." });
});

test("following up on an open commitment on our side prompts the owner to supply their action", async () => {
	const f = fixture([]);
	const mail = { ...sent, body: "I’ll send you an invitation." };
	const result = await makeDraft(f.env, { ...input, request: { kind: "follow-up", conversationId: "one" }, thread: [thread[0]!, mail] });
	assert.doesNotMatch(result.text, /Thanks for your email|following up on my email/u);
	assert.deepEqual(result.ownerBlanks.map(({ label }) => label), ["add your next action"]);
	assert.equal(f.calls(), 0);
});

test("a cold pitch does not make the writer owe the prospect a reply", async () => {
	const f = fixture([{ lines: [{ kind: "action", action: "follow_up" }] }]);
	const mail = { ...sent, body: "I’ll send you an invitation if you are interested." };
	const result = await makeDraft(f.env, { ...input, request: { kind: "follow-up", conversationId: "one" }, thread: [mail] });
	assert.match(result.text, /following up on my email/u);
	assert.deepEqual(result.ownerBlanks, []);
	assert.equal(f.calls(), 1);
});

test("waiting for their call is not a promise to call them", async () => {
	const f = fixture([{ lines: [{ kind: "action", action: "follow_up" }] }]);
	const mail = { ...sent, body: "I’ll be waiting for your call." };
	const result = await makeDraft(f.env, { ...input, request: { kind: "follow-up", conversationId: "one" }, thread: [thread[0]!, mail] });
	assert.match(result.text, /following up on my email/u);
	assert.deepEqual(result.ownerBlanks, []);
	assert.equal(f.calls(), 1);
});

test("a thread in neither English nor Arabic is answered with the languages drafts are written in", async () => {
	const f = fixture([]);
	for (const body of ["Bonjour, pouvez-vous nous envoyer le devis avant vendredi ? Merci", "Hola, ¿nos puede enviar la cotización? Gracias", "Можете прислать предложение?"]) {
		await assert.rejects(makeDraft(f.env, { ...input, thread: [{ ...thread[0]!, body }] }), { message: "Drafts are written in English or Arabic." });
	}
	assert.equal(f.calls(), 0);
	assert.equal(draftContext({ ...input, thread: [{ ...thread[0]!, body: "Hi, could you send the quote for the team before Friday? Merci" }] }).language, "English");
});

test("an answer the owner must write names the ask it answers, in their words", async () => {
	const asks: Evidence[] = [
		{ id: "a1", kind: "ask", status: "open", messageId: "theirs", side: "them", text: "Does a WhatsApp enquiry from someone already in the CRM create a second record?" },
		{ id: "a2", kind: "ask", status: "open", messageId: "theirs", side: "them", text: "Can you send the contract?" },
	];
	const options = { language: "English" as const, following: false, targetId: "theirs", asks };
	assert.deepEqual(renderDraftLines([{ kind: "owner", cites: ["a2"] }, { kind: "owner" }], asks, options).map(({ text }) => text),
		["{{Answer: Can you send the contract?}}", "{{Answer: Does a WhatsApp enquiry from someone already in the CRM create a…}}"]);
	assert.deepEqual(renderDraftLines([{ kind: "owner" }], asks, { ...options, language: "Arabic" }).map(({ text }) => text),
		["{{رد على: Does a WhatsApp enquiry from someone already in the CRM create a…}}"]);
	assert.deepEqual(renderDraftLines([{ kind: "owner" }], [], { ...options, asks: [] }).map(({ text }) => text), ["{{your answer}}"]);
	assert.deepEqual(renderDraftLines([{ kind: "owner" }], [], { ...options, asks: [{ ...asks[0]!, text: "Plus One: https://www.instagram.com/plusoneegy" }] }).map(({ text }) => text), ["{{your answer}}"]);
	assert.deepEqual(renderDraftLines([{ kind: "owner" }], [], { ...options, asks: [{ ...asks[0]!, text: "\"Is there an alternative to Y?\"" }], topic: "People are asking how to find leads" }).map(({ text }) => text),
		["{{Reply about: People are asking how to find leads}}"]);
	assert.deepEqual(renderDraftLines([{ kind: "owner" }], [], { ...options, asks: [{ ...asks[0]!, text: "Hi Zeyad, can you show me how the lead gets routed?" }] }).map(({ text }) => text),
		["{{Answer: can you show me how the lead gets routed?}}"]);
	assert.deepEqual(renderDraftLines([{ kind: "acknowledgement", text: "Thanks for letting me know about the launch." }], asks, options).map(({ text }) => text),
		["Thanks for letting me know.", "{{Answer: Does a WhatsApp enquiry from someone already in the CRM create a…}}", "{{Answer: Can you send the contract?}}"]);
	assert.deepEqual(renderDraftLines([{ kind: "claim", text: "We can start Monday.", cites: ["a1"] }, { kind: "owner" }, { kind: "owner" }, { kind: "owner" }], asks, options)
		.map(({ text }) => text), ["{{Answer: Does a WhatsApp enquiry from someone already in the CRM create a…}}", "{{Answer: Can you send the contract?}}"]);

	const ledger = emptyLedger(mailboxId);
	addMessageEvidence(ledger, { id: "one", at: thread[0]!.date!, by: "them", body: "Can you send the contract?", recipient: mailboxId, rosterName: null,
		author: { address: "prospect@example.com", name: null, company: null, role: null } });
	const f = fixture([{ lines: [] }]);
	const result = await makeDraft(f.env, { ...input, thread: [{ ...thread[0]!, body: "Can you send the contract?" }], ledger: { ...ledger, owed: "us", eventSeq: 1 } });
	assert.deepEqual(result.ownerBlanks.map(({ label }) => label), ["Answer: Can you send the contract?"]);
});

test("a follow-up with nothing checkable from the model carries our open ask forward in our words", async () => {
	const ask = "Could you send the floor plans?";
	const mail = { ...sent, body: `Here is the proposal. ${ask}` };
	const ledger = emptyLedger(mailboxId);
	addMessageEvidence(ledger, { id: "sent", at: sent.date, by: "us", body: mail.body, recipient: sent.recipient, rosterName: null,
		author: { address: mailboxId, name: null, company: null, role: null } });
	const f = fixture([{ lines: [] }]);
	const result = await makeDraft(f.env, { ...input, mailboxId: sent.sender, request: { kind: "follow-up", conversationId: "one" },
		thread: [thread[0]!, mail], ledger: { ...ledger, owed: "them", eventSeq: 2 } });
	assert.match(result.text, /following up on my email of 3 January\.\nCould you send the floor plans\?$/u);
	assert.deepEqual(result.ownerBlanks, []);
});
