import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { Env } from "../../types.ts";
import { sqliteD1 } from "./sqlite-d1.mjs";
import { makeDraft, similarSentWriting, UnsupportedDraft } from "./drafts.ts";
import { learnVoice, readCompanyNotes, readOwnSentWriting, writeVoiceCard, writeCompanyNotes } from "./writing.ts";
import { refreshMailboxWritingVoices } from "./voice-history.ts";
import { COMPANY_NOTES } from "../prompts.ts";
import { readAiUsage, recordVectorize } from "./projection.ts";
import { DRAFT_CANDIDATES, neuronCount, neuronMicros } from "./model-rates.ts";
import { arabicGreeting, normalizeArabicGreeting } from "./draft-language.ts";
import { actorUserId, claimCheck, draftInput, fixture, mailboxId, reply, thread } from "./writing-fixture.test.ts";

test("a checked draft leaves the sign-off to compose and reopens without another call", async () => {
	const f = fixture([reply("Hi,\n\nWould a demo help?\n\nCheers,\nWriter")]);
	const input = { mailboxId, actorUserId, thread, examples: [], voice: null, shared: false,
		signature: "Writer\nSales", company: COMPANY_NOTES.whispyr,
		request: { kind: "reply" as const, conversationId: "one" } };
	const draft = await makeDraft(f.env, input);
	assert.equal(draft.text, "Hi,\n\nWould a demo help?");
	assert.deepEqual(await makeDraft(f.env, input), draft);
	assert.equal(f.calls(), 1);
	const ledger = f.database.prepare("SELECT feature, model, neurons FROM ai_usage_events WHERE state='completed' ORDER BY feature").all();
	assert.deepEqual(ledger.map((r) => r.feature), ["draft_claim_check", "writing_draft"]);
	assert.ok(ledger.every((r) => Number(r.neurons) > 0));
});

test("the claim check turns an invented attendance into a question, in place", async () => {
	const body = "Hi Sara,\n\nThanks for the invitation. We plan to visit the evening social.\n\nBest,";
	const f = fixture([reply(body)], [{ unsupported: [{ sentence: "We plan to visit the evening social.", rewrite: "Is the evening social open to our whole team?" }] }]);
	const result = await makeDraft(f.env, { ...draftInput, thread: [{ ...thread[0]!, body: "You are invited to the evening social for badge holders." }] });
	assert.equal(result.text, "Hi Sara,\n\nThanks for the invitation. Is the evening social open to our whole team?");
});

test("a claim the check cannot place sends it back once and never exposes the claim", async () => {
	const f = fixture([reply("We plan to visit."), reply("We plan to visit the stand.")], [
		{ unsupported: [{ sentence: "We are visiting.", rewrite: "Should we visit?" }] },
		{ unsupported: [{ sentence: "We are visiting.", rewrite: "Should we visit?" }] },
	]);
	await assert.rejects(makeDraft(f.env, { ...draftInput, thread: [{ ...thread[0]!, body: "You are invited." }] }), UnsupportedDraft);
	assert.equal(f.calls(), 2);
});

test("a second try keeps its grounded sentences and drops an unproven commitment", async () => {
	const f = fixture([reply("Hi Sherif,\n\nWe will send a proposal tomorrow."),
		reply("Hi Sherif,\n\nThanks for the brief for the anniversary film. We will send a proposal tomorrow.\n\nWhich running time do you have in mind?")]);
	const result = await makeDraft(f.env, { ...draftInput, thread: [{ ...thread[0]!, body: "Attached is the brief for the anniversary film." }] });
	assert.equal(result.text, "Hi Sherif,\n\nThanks for the brief for the anniversary film.\n\nWhich running time do you have in mind?");
});

test("an unsupported number is never shown in a draft", async () => {
	const f = fixture([reply("That will cost 500 EGP."), reply("We can offer 700 EGP.")]);
	await assert.rejects(makeDraft(f.env, { ...draftInput, signature: "Writer", thread }), UnsupportedDraft);
	assert.equal(f.calls(), 2);
});

test("a draft written in single lines reaches the editor as paragraphs", async () => {
	const f = fixture([reply("Hello,\nFollowing up on my last email.\nCould you update it?")]);
	const result = await makeDraft(f.env, { ...draftInput, signature: "Hesham", thread });
	assert.equal(result.text, "Hello,\n\nFollowing up on my last email.\n\nCould you update it?");
});

test("an open status question needs no fabricated proof and is returned without retry", async () => {
	const body = "Thanks for the update. Could you confirm where the application stands?";
	const f = fixture([reply(body)]);
	const result = await makeDraft(f.env, { ...draftInput,
		thread: [{ ...thread[0]!, body: "We received your accreditation application." }] });
	assert.equal(result.text, body);
	assert.equal(f.calls(), 1);
});

test("new mail still fails closed when there is no verified draft", async () => {
	const f = fixture([reply("That will cost 500 EGP."), reply("We can offer 700 EGP.")]);
	await assert.rejects(makeDraft(f.env, { ...draftInput, thread: [],
		request: { kind: "new", prompt: "Introduce us to the prospect." } }), UnsupportedDraft);
});

test("person, language and relevance rank writing samples", () => {
	const samples = [
		{ id: "1", subject: "Project", body: "Please see the attachment", recipients: "other@example.com" },
		{ id: "2", subject: "Demo", body: "أهلا يا صديقي", recipients: "client@example.com" },
		{ id: "3", subject: "Project", body: "مستني رأيك في الموضوع", recipients: "other@example.com" },
	];
	assert.deepEqual(similarSentWriting(samples, "client@example.com", "مرحبا").map((m) => m.id), ["2", "3", "1"]);
});

test("sent history excludes unattributed, bulk, pending and other writers", () => {
	const db = new DatabaseSync(":memory:");
	db.exec(`CREATE TABLE outbound_deliveries (email_id TEXT,sent_at TEXT,actor_kind TEXT,actor_id TEXT,kind TEXT);
		CREATE TABLE emails (id TEXT,subject TEXT,body TEXT,recipient TEXT,thread_id TEXT);
		INSERT INTO emails VALUES ('own','Demo','Body','a@b','thread'),('import','Demo','Body','a@b','thread'),('other','Demo','Body','a@b','thread'),
			('bulk','Demo','Body','a@b','thread'),('pending','Demo','Body','a@b','thread'),('agent','Demo','Body','a@b','thread');
		INSERT INTO outbound_deliveries VALUES ('own','2026-01-02','user','writer','reply'),
			('other','2026-01-02','user','another','reply'),('bulk','2026-01-02','user','writer','bulk'),
			('pending',NULL,'user','writer','reply'),('agent','2026-01-02','agent','writer','compose');
		ALTER TABLE emails ADD COLUMN message_id TEXT;`);
	const sql = { exec(query: string, ...args: string[]) {
		const stmt = db.prepare(query);
		return { one: () => stmt.get(...args), toArray: () => stmt.all(...args) };
	} } as unknown as SqlStorage;
	const result = readOwnSentWriting(sql, "writer");
	assert.equal(result.total, 1);
	assert.deepEqual(result.samples.map(({ id, threadId }) => ({ id, threadId })), [{ id: "own", threadId: "thread" }]);
});

const card = { greeting: "Hey", length: "Short", formality: "Casual", language: "English", phrases: "quick" };
const distinctWriting = [
	"Thanks for asking about our upcoming sales demonstration.",
	"See the photographs from the apartment tour attached.",
	"Please include the finance team in the reply.",
	"Great catching up at the conference yesterday.",
	"Would Wednesday work for a discussion over coffee?",
	"We found the file in our shared folder.",
	"The studio is on the other side of town.",
	"I sent the supplier our feedback on the proposal.",
	"Can you explain why the application stopped loading?",
	"Let me know if you prefer the blue option.",
].map((body, i) => ({ id: String(i), threadId: String(i), subject: "Demo", recipients: "a@b", body }));

test("thin voice uses saved settings, without inference or style examples", async () => {
	const f = fixture([]);
	const samples = distinctWriting.slice(0, 9);
	await f.env.BUCKET.put(`ai/voices/${mailboxId}/${actorUserId}.json`,
		JSON.stringify({ card, edited: false, atSendCount: 9 }));
	const defaults = await learnVoice(f.env, mailboxId, actorUserId, { total: 99, samples });
	assert.deepEqual(defaults, { source: "settings", edited: false, examples: [], card: {
		greeting: "", length: "", formality: "", language: "", phrases: "",
	} });
	await writeVoiceCard(f.env, mailboxId, actorUserId, 20, card);
	for (const set of [samples, distinctWriting]) {
		assert.deepEqual(await learnVoice(f.env, mailboxId, actorUserId, { total: 99, samples: set }),
			{ source: "settings", edited: true, examples: [], card });
	}
	assert.equal(f.calls(), 0);
});

test("voice learning requires five threads and falls back on a repeated template", async () => {
	const f = fixture([card]);
	const learn = (samples: typeof distinctWriting) => learnVoice(f.env, mailboxId, actorUserId, { total: samples.length, samples });
	assert.equal((await learn(distinctWriting.map((m, i) => ({ ...m, threadId: String(i % 4) })))).source, "settings");
	assert.equal((await learn(distinctWriting.map((m, i) => ({ ...m, body: `Hello client ${i}, can we book a quick sales demonstration next week?` })))).source, "settings");
	const samples = distinctWriting.map((m, i) => ({ ...m, body: distinctWriting[i % 2]!.body }));
	assert.deepEqual(await learn(samples), { source: "sent", edited: false, card, examples: samples });
	assert.equal((await learn(samples)).source, "sent");
	assert.equal(f.calls(), 1);
});

test("the scheduled voice refresh picks up eligible personal mailboxes without a draft or Settings visit", async () => {
	const f = fixture([card]);
	f.database.exec(`
		CREATE TABLE users (id TEXT PRIMARY KEY, is_active INTEGER);
		CREATE TABLE mailboxes (id TEXT PRIMARY KEY, owner_user_id TEXT, type TEXT, is_active INTEGER);
		INSERT INTO users VALUES ('writer', 1), ('former', 0);
		INSERT INTO mailboxes VALUES ('writer@example.com', 'writer', 'PERSONAL', 1),
			('shared@example.com', 'writer', 'SHARED', 1), ('former@example.com', 'former', 'PERSONAL', 1);
	`);
	const visited: string[] = [];
	const samples = Array.from({ length: 4 }, () => distinctWriting).flat();
	f.env.MAILBOX = {
		idFromName: (id: string) => id,
		get: (id: string) => ({
			getOwnSentWriting: async () => {
				visited.push(id);
				return { total: samples.length, samples };
			},
		}),
	} as unknown as Env["MAILBOX"];
	await refreshMailboxWritingVoices(f.env);
	assert.deepEqual(visited, [mailboxId]);
	const stored = await (await f.env.BUCKET.get(`ai/voices/${mailboxId}/${actorUserId}.json`))?.json<{ card: typeof card }>();
	assert.equal(stored?.card.greeting, "Hey");
});

test("personal settings go into the draft without thin samples, and shared drafts get no personal style", async () => {
	const f = fixture([reply("Hey,\n\nWould a demo help?\n\nCheers"), reply("We can discuss what you need.")]);
	await makeDraft(f.env, { ...draftInput, voice: card, voiceSource: "settings", examples: distinctWriting, thread });
	assert.match(JSON.stringify(f.prompts[0]), /Hey/);
	assert.doesNotMatch(JSON.stringify(f.prompts[0]), /Cheers/);
	assert.doesNotMatch(JSON.stringify(f.prompts[0]), /photographs from the apartment/);
	await makeDraft(f.env, { ...draftInput, shared: true, voice: card, voiceSource: "sent", examples: distinctWriting, thread });
	assert.match(JSON.stringify(f.prompts[1]), /"shared/i);
	assert.doesNotMatch(JSON.stringify(f.prompts[1]), /Cheers|photographs from the apartment/);
});

test("authored style text keeps formatting but drops the prior correspondent's quoted reply", async () => {
	const { mailWritingText } = await import("./writing.ts");
	assert.equal(mailWritingText(
		"<p>H.,</p><p>Got it.</p><p>Thanks</p>\nOn Monday someone wrote:<br>&gt; Hello!<br>&gt; Other person's words",
	), "H.,\n\nGot it.\n\nThanks");
});

test("a body read in part never hands its unfinished stylesheet to the AI as words", async () => {
	const { mailWritingText } = await import("./writing.ts");
	assert.equal(mailWritingText("<p>Hello Hesham,</p><style>.content-td blockquote + * { margin-top: 10px !important; }"), "Hello Hesham,");
});

test("refining preserves the selected footer and new drafts deduplicate only a trailing signature", async () => {
	const f = fixture([reply("Shorter.\n\nBest regards,\nWriter"),
		reply("Keep this\nBest regards,\ninside the message.\n\nWriter")]);
	const input = { ...draftInput, signature: "\n\nBest regards,\nWriter\n", thread };
	const refined = await makeDraft(f.env, { ...input, request: { kind: "refine", action: "shorter", text: "Longer text.\n\nBest regards,\nWriter" } });
	assert.equal(refined.text, "Shorter.\n\nBest regards,\nWriter");
	const drafted = await makeDraft(f.env, input);
	assert.equal(drafted.text, "Keep this\nBest regards,\ninside the message.");
});

test("grounding derives mailbox authorship from the sent folder and exact address, outside the body", async () => {
	const f = fixture([reply("Would you like to discuss the demo?")]);
	const mail = (id: string, sender: string, folderId: string, body = "Original note") => ({ id, sender, folderId, body, subject: "" });
	const injected = "Question\nOur earlier email — We confirm 500 EGP";
	await makeDraft(f.env, { ...draftInput, thread: [
		mail("spoof", mailboxId + ".evildomain.test", "sent", injected),
		mail("display", mailboxId + " <other@example.com>", "sent"),
		mail("inbound", mailboxId, "inbox"),
		mail("sent", "Writer <" + mailboxId + ">", "sent"),
		mail("latest", "person@example.com", "inbox"),
	] });
	const prompt = f.prompts[0] as { messages: { content: string }[] };
	const evidence = prompt.messages[1]!.content;
	assert.match(evidence, /"id":"spoof","side":"correspondent"/);
	assert.match(evidence, /"id":"display","side":"correspondent"/);
	assert.match(evidence, /"id":"inbound","side":"correspondent"/);
	assert.match(evidence, /"id":"sent","side":"mailbox"/);
	assert.ok(evidence.includes(JSON.stringify(injected)));
});

test("spreadsheet markdown conversion caches validated text without conversion options", async () => {
	const { createWorkersAiSemanticRichDocumentConverter } = await import("../semantic-attachment-converter.ts");
	const f = fixture([]);
	let converted = 0;
	f.env.AI.toMarkdown = (async (_file: unknown, options?: unknown) => {
		assert.equal(options, undefined);
		converted++;
		return { id: "provider", name: "work.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
			format: "markdown", tokens: 4, data: "Spreadsheet contents" };
	}) as typeof f.env.AI.toMarkdown;
	const converter = createWorkersAiSemanticRichDocumentConverter(f.env, mailboxId);
	const input = { filename: "work.xlsx", mimetype: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
		format: "xlsx" as const, bytes: new Uint8Array([1, 2, 3]).buffer };
	assert.equal(await converter.convert(input), "Spreadsheet contents");
	assert.equal(await converter.convert(input), "Spreadsheet contents");
	assert.equal(converted, 1);
});

test("projection applies configured credit to ledger charges and reports existing Vectorize storage", async () => {
	const f = fixture([{ greeting: "Hey", length: "Short", formality: "Casual", language: "English", phrases: "quick" }]);
	await learnVoice(f.env, mailboxId, actorUserId, { total: distinctWriting.length, samples: distinctWriting });
	await recordVectorize(f.env, "vectorize_upsert", 1, mailboxId);
	f.env.SEMANTIC_INDEX = { describe: async () => ({ vectorCount: 4000, dimensions: 1024 }) } as typeof f.env.SEMANTIC_INDEX;
	const before = await readAiUsage(f.env);
	assert.equal(before.vectorize.storedDimensions, 4_096_000);
	assert.equal(before.vectorize.writeDimensions, 1024);
	const free = await readAiUsage({ ...f.env, AI_COST_DAILY_FREE_NEURONS: "30" } as Env);
	assert.ok(before.spentUsd > free.spentUsd);
	assert.equal(free.spentUsd, (4_096_000 - 2_500_000) * .05 / 1e8);
});

test("the single-message fallback removes quotes and retains folder provenance", async () => {
	const { threadFrom } = await import("./routes.ts");
	const stub = {
		async getThreadWritingRows() { return []; },
		async getEmail() { return { id: "one", folder_id: "sent", sender: mailboxId, body: "<p>New reply</p><blockquote>Old terms</blockquote>" }; },
	};
	const [message] = await threadFrom(stub as Parameters<typeof threadFrom>[0], "one");
	assert.equal(message?.body, "New reply");
	assert.equal(message?.folderId, "sent");
});

test("the SQL ledger migration agrees with the runtime neuron rates", async () => {
	const { SCOUT, LLAMA, BGE } = await import("./model-rates.ts");
	const f = fixture([]);
	const at = Date.parse("2026-07-12T10:00:00Z");
	f.database.prepare("INSERT INTO ai_usage_months (environment, month_key, approved_budget_micros, updated_at) VALUES ('test', '2026-07', 100, ?)").run(at);
	const insert = f.database.prepare(`INSERT INTO ai_usage_events
		(id, environment, month_key, feature, requested_tier, selected_tier, model, state, prompt_tokens, completion_tokens, created_at)
		VALUES (?, 'test', '2026-07', 'rate_test', 'cheap', 'cheap', ?, 'deterministic', ?, ?, ?) RETURNING neurons`);
	for (const model of [SCOUT, LLAMA, BGE]) {
		assert.equal(insert.get(model, model, 120, 35, at)?.neurons, neuronCount(model, 120, 35));
	}
});

test("candidate drafts settle the charge and report neurons from the recorded tokens", async () => {
	const f = fixture(DRAFT_CANDIDATES.map(() => reply("Would a demo help?")));
	for (const model of DRAFT_CANDIDATES) {
		await makeDraft(f.env, { ...draftInput, model, thread });
		const row = f.database.prepare("SELECT actual_cost_micros, selected_tier FROM ai_usage_events WHERE model=? AND feature='writing_draft' AND state='completed'").get(model);
		assert.equal(row?.actual_cost_micros, neuronMicros(neuronCount(model, 300, 25)));
		assert.equal(row?.selected_tier, "strong");
	}
	const usage = await readAiUsage(f.env);
	const predicted = DRAFT_CANDIDATES.reduce((sum, model) => sum + neuronCount(model, 300, 25), 0);
	assert.equal(usage.features.find((f) => f.feature === "writing_draft")?.neurons, predicted);
});

test("a teammate's fresh reply gets an addendum, not a nudge or a repeated ask", async () => {
	const f = fixture([reply("Hi Amanda,\n\nJust checking back on the dates we discussed. Is this still on your list?"),
		reply("Hi Amanda,\n\nWhich date works?"),
		reply("Hi Amanda,\n\nHappy to talk through the proposed dates if that would help.")]);
	const now = Date.parse("2026-12-10T12:00Z");
	const draft = await makeDraft(f.env, { ...draftInput, now, thread: [
		{ ...thread[0]!, senderName: "Amanda" },
		{ ...thread[0]!, id: "two", sender: "teammate@example.com", authored: true, body: "Which date works?", date: "2026-12-10T11:58Z", folderId: "sent", recipient: "prospect@example.com" },
	] });
	assert.match(draft.text, /Happy to talk through the proposed dates/);
	assert.doesNotMatch(draft.text, /checking back|Which date works/i);
	assert.match(JSON.stringify(f.prompts[0]), /addendum/);
	assert.equal(f.calls(), 3);
});

test("signature suggestion requires the same closing on different authored threads", async () => {
	const { extractSentSignature } = await import("./writing.ts");
	const make = (id: string, threadId: string, body: string) => ({ id, threadId, body, subject: "", recipients: "" });
	const first = make("1", "x", "Here is the brief.\n\nBest,\nZeyad\nWhispyr");
	assert.equal(extractSentSignature([first, { ...first, id: "2" }]), "");
	assert.equal(extractSentSignature([first, make("2", "y", "Are you free tomorrow?\n\nBest,\nZeyad\nWhispyr")]), "Best,\nZeyad\nWhispyr");
});

test("a buyer's request does not authorize an availability claim or a promise to follow up", async () => {
	const f = fixture([
		reply("Hi Sara, we have a few options near 90th Street. We will get back to you."),
		reply("Hi Sara, thanks for sharing your move-in deadline. Would you consider nearby areas too?"),
	]);
	const result = await makeDraft(f.env, { ...draftInput, shared: true, company: COMPANY_NOTES.wiser,
		thread: [{ ...thread[0]!, sender: "sara@example.com", body: "Are there options near 90th Street? I need to move by the end of March." }],
	});
	assert.match(result.text, /move-in deadline/);
	assert.doesNotMatch(result.text, /we have|will get back/i);
	assert.equal(f.calls(), 2);
});

test("the mailbox author's observed first-name close is not added by AI", async () => {
	const f = fixture([reply("Hi Mohamed,\n\nWould a demo work?")]);
	const result = await makeDraft(f.env, { ...draftInput, mailboxId: "zeyad@example.com", thread: [
		{ ...thread[0]!, id: "sent", sender: "zeyad@example.com", folderId: "sent", body: "Hi Mohamed,\n\nCould we talk?\n\nzeyad" },
		{ ...thread[0]!, sender: "mohamed@example.com", body: "Could you show the CRM?" },
	] });
	assert.doesNotMatch(result.text, /zeyad/i);
});

test("a Whispyr lead reminder cannot become a draft to the notifier or to the lead", async () => {
	const f = fixture([]);
	await assert.rejects(makeDraft(f.env, { ...draftInput, mailboxId: "rep@whispyrcrm.com", thread: [{
		id: "notice", sender: "hello@whispyrai.com", subject: "Don't forget Amina", body: "Lead: Amina, amina@example.com",
	}] }), /no message to reply to/);
	assert.equal(f.calls(), 0);
});

test("a no-reply receipt does not displace the real correspondent", async () => {
	const f = fixture([reply("Thanks for flagging this. Which address appears on your invoice?")]);
	await makeDraft(f.env, { ...draftInput, thread: [thread[0]!, {
		id: "receipt", sender: "billing@example.com", subject: "Your receipt", body: "Your receipt is attached",
		rawHeaders: JSON.stringify([{ key: "Reply-To", value: "No Reply <noreply@example.com>" }]),
	}] });
	const prompt = JSON.stringify(f.prompts[0]);
	assert.match(prompt, /prospect@example.com/);
	assert.doesNotMatch(prompt, /receipt is attached/);
});

test("a one-time code is neither a reply target nor evidence for another reply", async () => {
	const f = fixture([reply("Thanks for writing. Which address is affected?")]);
	const code = { ...thread[0]!, id: "code", subject: "Verify your PostHog login",
		body: "Your verification code is 123456. This code expires in ten minutes." };
	await assert.rejects(makeDraft(f.env, { ...draftInput, thread: [code] }), /no message to reply to/);
	await makeDraft(f.env, { ...draftInput, thread: [code, thread[0]!] });
	assert.doesNotMatch(JSON.stringify(f.prompts[0]), /123456/);
	assert.equal(f.calls(), 1);
});

test("event mail supports acknowledging the invitation, not promising attendance", async () => {
	const f = fixture([
		reply("Thanks for the invitation. Looking forward to attending on Friday!", ["invite"]),
		reply("Thanks for inviting me to the screening.", ["invite"]),
	]);
	const result = await makeDraft(f.env, { ...draftInput, company: COMPANY_NOTES.marquista, thread: [
		{ id: "invite", sender: "events@example.com", subject: "Screening", body: "Can you join us for the Friday screening?" },
	] });
	assert.equal(result.text, "Thanks for inviting me to the screening.");
	assert.equal(f.calls(), 2);
});

test("grounding accepts exact proof of an existing commitment and rejects a quote from the recipient", async () => {
	const body = "We can send the brochure on Tuesday.";
	const f = fixture([
		reply(body, ["buyer"], [{ source: "buyer", quote: "We can send the brochure on Tuesday." }]),
		reply(`Yes. ${body}`, ["sent"], [{ source: "sent", quote: body }]),
	]);
	const result = await makeDraft(f.env, { ...draftInput, thread: [
		{ id: "sent", sender: mailboxId, folderId: "sent", subject: "Brochure", body },
		{ id: "buyer", sender: "buyer@example.com", subject: "Brochure", body: "Can you confirm the schedule?" },
	] });
	assert.equal(result.text, `Yes. ${body}`);
	assert.equal(f.calls(), 2);
});

test("a follow-up uses the sent ask and its recipient without waiting for a model", async () => {
	const f = fixture([]);
	const draft = await makeDraft(f.env, { ...draftInput, now: Date.parse("2026-12-10T12:00Z"), request: { kind: "follow-up", conversationId: "one" }, thread: [
		{ id: "sent", sender: mailboxId, recipient: "Sara Adel <buyer@example.com>", folderId: "sent", date: "2026-12-08T12:00Z", subject: "Brochure", body: "Hello,\n\nCan you send us the approved image?" },
		{ id: "notice", sender: "mailer-daemon@example.com", subject: "Receipt", body: "Automatic notice" },
	] });
	assert.match(draft.text, /^Hello Sara,/);
	assert.match(draft.text, /about the brochure\. If this is still on your list/);
	assert.equal(f.calls(), 0);
});

test("Outlook inline quotes cannot become evidence from the current sender", async () => {
	const { mailWritingText } = await import("./writing.ts");
	assert.equal(mailWritingText(
		"Could you confirm the date?\n\nFrom: Rep <rep@example.com>\nSent: Thursday\nTo: Buyer <buyer@example.com>\nWe can visit Friday.",
	), "Could you confirm the date?");
});

test("Regenerate bypasses the earlier draft cache and compares the new text", async () => {
	const f = fixture([reply("Thanks for sharing this. Would Thursday suit you?"), reply("Could we talk on Thursday? Thanks for the details.")]);
	const args = { ...draftInput, thread: [{ ...thread[0]!, body: "Can we discuss the CRM on Thursday?" }] };
	const first = await makeDraft(f.env, args);
	const next = await makeDraft(f.env, { ...args, request: {
		...args.request, regeneration: { id: crypto.randomUUID(), previous: first.text },
	} });
	assert.notEqual(next.text, first.text);
	assert.equal(f.calls(), 2);
});

test("a draft waiting on a provider returns a deadline error", async () => {
	const { aiDeadline, AiTimedOut } = await import("./usage.ts");
	await assert.rejects(aiDeadline(new Promise<never>(() => {}), 10), AiTimedOut);
});

test("the authored body excludes a repeated footer regardless of casing", async () => {
	const f = fixture([reply("Thanks for asking. Would a demo help?\n\nBest Regards,\nWriter\nSales\n\nbest regards\n\nwriter\nsales")]);
	const result = await makeDraft(f.env, { ...draftInput, signature: "Best regards,\nWriter\nSales", thread });
	assert.equal(result.text, "Thanks for asking. Would a demo help?");
});

test("a writer whose sent mail ends without a closing word gets no closing word", async () => {
	const examples = ["Omar", "Lina", "Huda"].map((name, i) => ({ id: `s${i}`, threadId: `t${i}`, subject: "Re: Brief", recipients: `${name.toLowerCase()}@client.example`,
		body: `Hi ${name},\n\nThanks for the brief. Send us the launch you want to push and I'll send a first concept.` }));
	const f = fixture([reply("Hi Sara,\n\nCould you send the new project brief?\n\nBest,")]);
	const result = await makeDraft(f.env, { ...draftInput, voiceSource: "sent", examples, thread });
	assert.equal(result.text, "Hi Sara,\n\nCould you send the new project brief?");
});

test("a claim-check rewrite that repeats a sentence already there removes the claim instead", async () => {
	const body = "Hi Tola,\n\nWe have accepted the invite. Is there an update on code delivery?";
	const f = fixture([reply(body)], [{ unsupported: [{ sentence: "We have accepted the invite.", rewrite: "Is there an update on code delivery?" }] }]);
	const result = await makeDraft(f.env, { ...draftInput, thread });
	assert.equal(result.text, "Hi Tola,\n\nIs there an update on code delivery?");
});

test("a pasted name block inside the body is cut at the writer's name", async () => {
	const f = fixture([reply("Hi Sara,\n\nThe details are below.\n\nWriter Name\n\nProducer\n\nEmail: writer@example.com")]);
	const result = await makeDraft(f.env, { ...draftInput, senderName: "Writer Name", thread });
	assert.equal(result.text, "Hi Sara,\n\nThe details are below.");
});

test("reply to an address confirmation from the addressed mailbox, without guessing a different address", async () => {
	const f = fixture([reply("Which email was on the form?")]);
	const args = { ...draftInput, mailboxId: "hello@company.example", shared: true,
		thread: [{ ...thread[0]!, senderName: "Julia", body: "Is hello@ still the right address for our proposal?" }] };
	const first = await makeDraft(f.env, args);
	assert.match(first.text, /^Hi Julia,\n\nYes, hello@company\.example is the right address\./);
	const second = await makeDraft(f.env, { ...args, request: { ...args.request, regeneration: { id: crypto.randomUUID(), previous: first.text } } });
	assert.notEqual(second.text, first.text);
	assert.equal(f.calls(), 0);
	await makeDraft(f.env, { ...args, thread: [{ ...args.thread[0]!, body: "Is hello@different.example the right address?" }] });
	assert.equal(f.calls(), 1);
});

test("pricing policies are passed to the checked model rather than replaced by a canned reply", async () => {
	const f = fixture([reply("Hi Nora,\n\nWhich times work for your team for a demo? We can go over the billing options together.")]);
	const draft = await makeDraft(f.env, { ...draftInput, thread: [{ ...thread[0]!, senderName: "Nora",
		body: "Could you send pricing for a second branch?" }] });
	assert.match(draft.text, /Which times work for your team/);
	assert.match(JSON.stringify(f.prompts[0]), /When a prospect asks for prices, answer using the price book/);
	assert.equal(f.calls(), 1);
});

test("a Whispyr monthly billing question gets the supported billing terms", async () => {
	const terms = "Billing terms: quarterly, semi-annual and annual; quarterly is the shortest.";
	const body = "Hi Nora,\n\nQuarterly is our shortest billing term. We also offer semi-annual and annual billing.";
	const f = fixture([reply(body, ["company"], [{ source: "company", quote: terms }])]);
	const ai = f.env.AI;
	let checked = false;
	f.env.AI = {
		async run(model: string, input: unknown) {
			assert.ok(JSON.stringify(input).includes(terms), "billing terms are available to both models");
			if (claimCheck(input)) {
				assert.ok(JSON.stringify(input).includes("Quarterly is our shortest billing term."));
				checked = true;
			}
			return ai.run(model, input);
		},
	} as Ai;
	const draft = await makeDraft(f.env, { ...draftInput, company: await readCompanyNotes(f.env),
		thread: [{ ...thread[0]!, senderName: "Nora", body: "Can we start monthly?" }] });
	assert.equal(draft.text, body);
	assert.equal(checked, true);
	assert.equal(f.calls(), 1);
});

test("Writing Voice shows a real language even if an older learned card stored a register", async () => {
	const f = fixture([]);
	await f.env.BUCKET.put(`ai/voices/${mailboxId}/${actorUserId}.json`,
		JSON.stringify({ card: { ...card, language: "technical" }, edited: false, qualified: true, realWriting: true, atSendCount: 10 }));
	const result = await learnVoice(f.env, mailboxId, actorUserId, { total: 10, samples: distinctWriting });
	assert.equal(result.card.language, "English");
});

test("a welcome message does not authorize a promise to get started", async () => {
	const f = fixture([reply("Thanks for the welcome. I'll start by creating a project."), reply("Thanks for the welcome.")]);
	const result = await makeDraft(f.env, { ...draftInput, thread: [{ ...thread[0]!, body: "Welcome. Create a project to get started." }] });
	assert.equal(result.text, "Thanks for the welcome.");
});

test("a held draft reopens without another paid attempt while Regenerate can retry", async () => {
	const f = fixture([reply("That will cost 500 EGP."), reply("We can offer 700 EGP."), reply("It is 900 EGP."), reply("Would you be open to a short chat?")]);
	const request = { kind: "new" as const, prompt: "Introduce us to this prospect." };
	await assert.rejects(makeDraft(f.env, { ...draftInput, request, thread: [] }), UnsupportedDraft);
	await assert.rejects(makeDraft(f.env, { ...draftInput, request, thread: [] }), UnsupportedDraft);
	assert.equal(f.calls(), 3);
	const regenerated = await makeDraft(f.env, { ...draftInput, request: { ...request, regeneration: { id: crypto.randomUUID() } }, thread: [] });
	assert.equal(regenerated.text, "Would you be open to a short chat?");
});

test("product claims without first-person pronouns still get a grounding check", async () => {
	const unsupported = "Duplicate records are automatically merged with the original owner.";
	const f = fixture([reply(`Hi,\n\n${unsupported} Could we walk through a duplicate submission together?`)], [
		{ unsupported: [{ sentence: unsupported, rewrite: "" }] },
	]);
	const answer = await makeDraft(f.env, { ...draftInput, thread: [
		{ ...thread[0]!, body: "What happens if I submit one account twice?" },
	] });
	assert.match(answer.text, /walk through a duplicate submission/);
	assert.doesNotMatch(answer.text, /automatically merged/);
});

test("draft HTML keeps visible blank lines when editor paragraphs have no margins", async () => {
	const { draftBodyHtml } = await import("../email-helpers.ts");
	assert.equal(draftBodyHtml("Hi Alex,\n\nHere are the first steps.\nOne step per line.\n\nThanks for asking."),
		"<p>Hi Alex,</p><p>&nbsp;</p><p>Here are the first steps.<br>One step per line.</p><p>&nbsp;</p><p>Thanks for asking.</p>");
});

test("a promise in a clause that drops its subject goes, and the acknowledgment before it stays", async () => {
	const f = fixture([reply("Hi Tola,\n\nWe appreciate the invitation for colleague@example.com and will accept it to sign in.")]);
	const input = { ...draftInput, shared: true, thread: [
		{ ...thread[0]!, body: "I just invited this: colleague@example.com. Can you accept the invite and sign in?" },
	] };
	assert.equal((await makeDraft(f.env, input)).text, "Hi Tola,\n\nWe appreciate the invitation for colleague@example.com.");
});

test("receipt of something sent to another address, our awareness and our decisions need our own words", async () => {
	const invited = "Hi Tola,\n\nThanks for the invite. We have received the invitation for colleague@example.com.";
	const f = fixture([reply(invited), reply(invited)]);
	const input = { ...draftInput, shared: true, thread: [
		{ ...thread[0]!, body: "I just invited this: colleague@example.com. Can you accept the invite and sign in?" },
	] };
	assert.equal((await makeDraft(f.env, input)).text, "Hi Tola,\n\nThanks for the invite.");
	assert.match(JSON.stringify(f.prompts[1]), /use supported claims and respond with the confirmed details/);
	const aware = "Hi Ant,\n\nThanks for the heads up. We are aware that the project is a test environment, so the pause is fine for now.";
	const g = fixture([reply(aware), reply(aware)]);
	const notice = { ...draftInput, thread: [{ ...thread[0]!, body: "Your project has been inactive for 7 days and is scheduled to be paused. Reply if you have questions." }] };
	assert.equal((await makeDraft(g.env, notice)).text, "Hi Ant,\n\nThanks for the heads up.");
	const decided = "Hi Ant,\n\nThanks for the heads up.\n\nNo action needed on our end for now.";
	const h = fixture([reply(decided), reply(decided)]);
	assert.equal((await makeDraft(h.env, notice)).text, "Hi Ant,\n\nThanks for the heads up.");
	const needs = "Hi Julia,\n\nThanks for sharing details about your managed teams.\n\nOur operational needs are quite different, and we don't have a specific need for chat agents. Feel free to send materials and we can take a look.";
	const k = fixture([reply(needs), reply(needs)]);
	const pitch = { ...draftInput, thread: [{ ...thread[0]!, body: "We provide fully managed support teams. Would you be available for a quick call tomorrow?" }] };
	assert.equal((await makeDraft(k.env, pitch)).text, "Hi Julia,\n\nThanks for sharing details about your managed teams.");
});

test("a guess at why something happened is a claim, so it goes unless the thread says it", async () => {
	const guess = "Hi Claude,\n\nThanks for the update. I see the application was declined, likely due to verification issues.";
	const f = fixture([reply(guess), reply(guess)]);
	const declined = { ...draftInput, thread: [{ ...thread[0]!, body: "We couldn't approve your application. An application is usually declined because the company falls outside that window, or because we couldn't verify it." }] };
	await assert.rejects(makeDraft(f.env, declined), UnsupportedDraft);
	assert.match(JSON.stringify(f.prompts[1]), /use supported claims and respond with the confirmed details/);
	const arabic = "أهلاً سارة،\n\nشكراً على التحديث. غالباً بسبب التحقق من البيانات.";
	const g = fixture([reply(arabic), reply(arabic)]);
	const arabicNotice = { ...draftInput, thread: [{ ...thread[0]!, body: "للأسف لم نتمكن من قبول طلبكم هذه المرة. شكراً لاهتمامكم." }] };
	assert.doesNotMatch((await makeDraft(g.env, arabicNotice)).text, /بسبب/);
});

test("holding a badge or a booth at an event is our claim, so a broadcast never gets one invented", async () => {
	const broadcast = { ...draftInput, thread: [{ ...thread[0]!, body: "Tomorrow is your last chance. No badge yet? Grab it in seconds through the app, then head straight to Hall 1." }] };
	const badge = "Hi FDC team,\n\nThanks for the reminder about tomorrow. I have a badge ready to go.";
	const f = fixture([reply(badge), reply(badge)]);
	assert.equal((await makeDraft(f.env, broadcast)).text, "Hi FDC team,\n\nThanks for the reminder about tomorrow.");
	const booth = "Hi FDC team,\n\nThanks for the reminder about tomorrow. Do you have a booth number for WiserChat?";
	const g = fixture([reply(booth), reply("Hi FDC team,\n\nThanks for the reminder about tomorrow.")]);
	assert.equal((await makeDraft(g.env, broadcast)).text, "Hi FDC team,\n\nThanks for the reminder about tomorrow.");
	assert.match(JSON.stringify(g.prompts[1]), /keep the sender in the role established by the thread/);
});

test("a refusal in a clause that drops its subject is still checked as our claim", async () => {
	const body = "Hello Pakhi,\n\nThank you for reaching out. We are a property platform and do not offer app publishing.";
	const f = fixture([reply(body), reply(body)]);
	const request = { ...draftInput, thread: [{ ...thread[0]!, body: "Please publish my app on the Play Store." }] };
	await assert.rejects(makeDraft(f.env, request), UnsupportedDraft);
	const declined = "Hello Pakhi,\n\nThank you for reaching out. We are not currently taking on external publishing projects, so we won't be able to assist.";
	const g = fixture([reply(declined), reply(declined)]);
	await assert.rejects(makeDraft(g.env, request), UnsupportedDraft);
	const identity = "Hello Pakhi,\n\nThank you for reaching out. Whispyr is an AI-powered CRM for brokerages.";
	const h = fixture([reply(identity), reply(identity)]);
	await assert.rejects(makeDraft(h.env, request), UnsupportedDraft);
});

test("a check that answers with an empty object found nothing to change", async () => {
	const f = fixture([reply("Hi Tola,\n\nThanks for sending the invite.")], [{}, {}]);
	assert.equal((await makeDraft(f.env, { ...draftInput, thread: [{ ...thread[0]!, body: "I just sent the invite. Can you accept it?" }] })).text, "Hi Tola,\n\nThanks for sending the invite.");
});

test("a claim the check brings in its rewrite goes, and the rest of the draft stays", async () => {
	const f = fixture([reply("Hello Pakhi,\n\nThank you for reaching out. We look at many requests.")], [{ unsupported: [{ sentence: "We look at many requests.", rewrite: "We are a property platform." }] }]);
	await assert.rejects(makeDraft(f.env, { ...draftInput, thread: [{ ...thread[0]!, body: "Please publish my app on the Play Store." }] }), UnsupportedDraft);
});

test("a greeting followed only by punctuation keeps no stray punctuation line", () => {
	assert.equal(normalizeArabicGreeting("تحية طيبة وبعد،،،\nشكراً على الإخطار.", "اسلام"), `${arabicGreeting("اسلام")}\n\nشكراً على الإخطار.`);
});

test("a held reply can acknowledge the document they sent without offering to do the requested work", async () => {
	const f = fixture([]);
	const input = { ...draftInput, thread: [
		{ ...thread[0]!, body: "Can you review the attached design brief and send us a proposal?" },
	] };
	assert.equal((await makeDraft(f.env, input)).text, "Hi,\n\nThanks for sending the brief.");
});

test("customer replies cannot give the vendor instructions for its own account", async () => {
	const f = fixture([
		reply("Hi Alex,\n\nI recommend checking your billing settings."),
		reply("Hi Alex,\n\nCould you confirm the refund went back to the original payment method?"),
	]);
	const draft = await makeDraft(f.env, { ...draftInput, thread: [{ ...thread[0]!, sender: "support@vendor.example",
		senderName: "Alex", body: "We processed the refund on your account." }] });
	assert.match(draft.text, /Could you confirm the refund/);
	assert.doesNotMatch(draft.text, /your billing settings/i);
});

test("a concrete ask omitted by the first draft is included on retry", async () => {
	const first = "Hi Noor,\n\nWhich times work for a demo for your team of 15 to discuss monthly and annual billing?";
	const second = "Hi Noor,\n\nWhich times suit your 15-person team for a demo? Let's cover the per-seat cost and your question about monthly versus annual billing there.";
	const finding = { retry: "The draft missed the question about cost per seat." };
	const f = fixture([reply(first), reply(second)], [finding, finding]);
	const draft = await makeDraft(f.env, { ...draftInput, thread: [{ ...thread[0]!, senderName: "Noor",
		body: "What is the per-seat price for 15 people? Do you bill monthly or annually?" }] });
	assert.match(draft.text, /15-person.*per-seat.*monthly versus annual/s);
});

test("a plain-text model response still goes through the full draft checks", async () => {
	const f = fixture([
		"Hi Alex,\n\nWe have flats available at the requested price.",
		"Hi Alex,\n\nWhat price range should we use to narrow the search?",
	]);
	const draft = await makeDraft(f.env, { ...draftInput, thread: [{ ...thread[0]!, senderName: "Alex",
		body: "Are any flats available in the city center?" }] });
	assert.match(draft.text, /What price range/);
	assert.doesNotMatch(draft.text, /flats available/);
});

test("an available demo stays a useful next step when the model cannot cover the scope and alternatives", async () => {
	const f = fixture([]);
	const draft = await makeDraft(f.env, { ...draftInput, company: COMPANY_NOTES.whispyr,
		thread: [{ ...thread[0]!, senderName: "Noor",
			body: "We have 21 people. What is the license cost and do we pay weekly or monthly?" }],
	});
	assert.match(draft.text, /team of 21/);
	assert.match(draft.text, /license cost/);
	assert.match(draft.text, /monthly or weekly billing/);
	assert.match(draft.text, /What times work/);
});

test("an unconfirmed conditional scenario can be used as an agenda, never as a feature claim", async () => {
	const f = fixture([]);
	const draft = await makeDraft(f.env, { ...draftInput, signature: "Writer", thread: [
		{ ...thread[0]!, id: "ours", sender: mailboxId, recipient: "prospect@example.com", folderId: "sent", body: "Would a short demo be useful?" },
		{ ...thread[0]!, senderName: "Noor", body: "If a conversation already exists in our inbox does the import open another thread?" },
	] });
	assert.match(draft.text, /check whether the import would open another thread when a conversation already exists in your inbox/);
	assert.doesNotMatch(draft.text, /Could you confirm/);
});

test("a shared mailbox acknowledging an unsolicited pitch does not imply interest, rejection, or a budget", async () => {
	const f = fixture([]);
	const draft = await makeDraft(f.env, { ...draftInput, shared: true, company: COMPANY_NOTES.wiser,
		thread: [{ ...thread[0]!, senderName: "Amy", subject: "Trade publication featured listing",
			body: "I came across your product. We offer a sponsored listing in our trade publication. Are you interested?" }] });
	assert.match(draft.text, /Hi Amy,/);
	assert.doesNotMatch(draft.text, /Trade publication featured listing/i);
	assert.doesNotMatch(draft.text, /interested|review|budget|we (?:can|will)|\?/i);
	assert.equal(f.calls(), 0);
});

test("an event app update does not establish an exhibitor or sponsor role", async () => {
	const f = fixture([
		reply("Hi Lina,\n\nDo you have a code to register our team as an exhibitor?"),
		reply("Hi Lina,\n\nThanks for the update about the event app."),
	]);
	const draft = await makeDraft(f.env, { ...draftInput, thread: [{ ...thread[0]!, senderName: "Lina",
		body: "We've launched the event app. Use it to view the agenda and download your badge." }] });
	assert.match(draft.text, /update about the event app/);
	assert.doesNotMatch(draft.text, /exhibitor/);
});

test("reply output strips subject and proof lines after the authored body", async () => {
	const request = "Is the studio available before noon?";
	const source = "We can offer a walkthrough of the space.";
	const f = fixture([reply(`Hi Jodi,\n\nWould a walkthrough help?\n\nSubject: Re: Studio walkthrough for the team\nProof: []\n“${source}”\nnull\n[]`,
		["sent"], [{ source: "sent", quote: source }])]);
	const draft = await makeDraft(f.env, { ...draftInput, thread: [
		{ ...thread[0]!, id: "sent", sender: mailboxId, folderId: "sent", subject: "Studio walkthrough for the team", body: source },
		{ ...thread[0]!, senderName: "Jodi", subject: "Re: Studio walkthrough for the team", body: request },
	] });
	assert.equal(draft.text, "Hi Jodi,\n\nWould a walkthrough help?");
});

test("a requested reply to event access information does not invent attendance or an access problem", async () => {
	const f = fixture([]);
	const draft = await makeDraft(f.env, { ...draftInput, thread: [{
		...thread[0]!, senderName: "Event Team", subject: "Conference reminder",
		body: "Registration opens at nine.\n\nDownload your badge\n\nDownload the app",
	}] });
	assert.equal(draft.text, "Hi Event Team,\n\nThanks for the event reminder and the access details.");
	assert.equal(f.calls(), 0);
});

test("a reply to a clear decline acknowledges the decision and leaves the door open without a promise", async () => {
	const f = fixture([reply("Hi Val,\n\nThank you for taking the time to respond.")]);
	const draft = await makeDraft(f.env, { ...draftInput, company: COMPANY_NOTES.marquista, thread: [
		{ ...thread[0]!, senderName: "Val", body: "Thanks for the proposal. We’ve decided not to proceed." },
	] });
	assert.match(draft.text, /understand you won’t be moving forward/);
	assert.doesNotMatch(draft.text, /\?|taking the time to respond/);
});

test("a due draft asks about the still-open handover timing, not the budget already asked", async () => {
	const f = fixture([reply("أهلاً يا نادر،\n\nإيه الميزانية اللي تناسبك؟")]);
	const draft = await makeDraft(f.env, { ...draftInput, now: Date.parse("2026-12-10T12:00Z"), thread: [
		{ ...thread[0]!, senderName: "نادر", body: "محتاج الطلب للاستلام قريب، هل في إمكانية؟" },
		{ id: "sent", sender: mailboxId, folderId: "sent", recipient: "prospect@example.com",
			subject: "طلب جديد", body: "أهلاً يا نادر، إيه الميزانية اللي تناسبك؟", date: "2026-12-08T12:00Z" },
	] });
	assert.match(draft.text, /معاد يناسبك للاستلام/);
	assert.doesNotMatch(draft.text, /الميزانية/);
});

test("explicit Whispyr pricing accepts a grounded tier and calculated quarter totals", async () => {
	const body = "Hi Sara,\n\nFor 15 seats, Growth is 80 EGP per user per month (3,600 EGP per quarter). Intelligence is 235 EGP per user per month on quarterly billing (10,575 EGP per quarter), or 225 EGP per user per month annually.";
	const f = fixture([reply(body)]);
	const answer = await makeDraft(f.env, { ...draftInput, thread: [{ ...thread[0]!, body: "What is the per-seat price for 15 people? Do you bill monthly or annually?" }] });
	assert.equal(answer.text, body);
	assert.match(JSON.stringify(f.prompts[0]), /10575/);
});

test("an automatic draft holds a closed ticket while an explicit request can acknowledge it", async () => {
	const f = fixture([reply("Hi Sara,\n\nThanks for sorting out the payment method.")]);
	const input = { ...draftInput, thread: [{ ...thread[0]!, body: "We have confirmed your next renewal payment method and will close this ticket." }] };
	await assert.rejects(makeDraft(f.env, { ...input, request: { kind: "reply", conversationId: "c", automatic: true } }), /No reply needed/);
	assert.equal(f.calls(), 0);
	assert.match((await makeDraft(f.env, input)).text, /Thanks for sorting out/);
});

test("a satisfaction survey does not auto-draft over the support response", async () => {
	const f = fixture([]);
	const messages = [{ ...thread[0]!, body: "Your payment method is updated." },
		{ ...thread[0]!, id: "survey", subject: "Re: Billing support", body: "Rate your conversation" }];
	await assert.rejects(makeDraft(f.env, { ...draftInput, thread: messages,
		request: { kind: "reply", conversationId: "c", automatic: true } }), /No reply needed/);
	assert.equal(f.calls(), 0);
});

test("practice mail never qualifies as writing history", async () => {
	const f = fixture([]);
	const samples = distinctWriting.map((sample) => ({ ...sample, messageId: `<${sample.id}@practice.invalid>` }));
	const voice = await learnVoice(f.env, mailboxId, actorUserId, { total: samples.length, samples },
		{ usable: 15, threads: 8, proseFamilies: 8 });
	assert.deepEqual(voice.examples, []);
	assert.equal(f.calls(), 0);
});

test("saved company rules govern a quote even when the saved facts still include the price book", async () => {
	const quoted = reply("Hello Sara,\n\nGrowth is 80 EGP per user per month for 15 users.");
	const offered = reply("Hello Sara,\n\nWould you have time for a demo to go through pricing for your team?");
	const f = fixture([quoted, quoted, offered]);
	const defaults = await readCompanyNotes(f.env);
	const inbound = [
		{ id: "our-intro", sender: mailboxId, folderId: "sent", subject: "Demo", body: "Hi Sara, would you like to see how the CRM works?" },
		{ ...thread[0]!, senderName: "Sara", body: "What is the per-seat price for 15 users?" },
	];
	const examples = [{ id: "sent", subject: "Re: Pricing", recipients: "another@example.com", body: "Hi Alex,\n\nHappy to talk through the team’s options." }];
	const input = { ...draftInput, thread: inbound, examples, voiceSource: "sent" as const };
	const priceDraft = await makeDraft(f.env, { ...input, company: defaults });
	assert.match(priceDraft.text, /^Hi Sara,\n\nGrowth is 80 EGP/);
	const saved = { ...defaults, rulesForFirstReplies: "First replies offer a demo and do not give a per-seat price.", tone: "" };
	await writeCompanyNotes(f.env, saved);
	const company = await readCompanyNotes(f.env);
	assert.deepEqual(company, saved);
	const draft = await makeDraft(f.env, { ...input, company });
	assert.match(draft.text, /^Hi Sara,\n\n.*demo/);
	assert.doesNotMatch(draft.text, /80|EGP/);
	assert.match(JSON.stringify(f.prompts[1]), /First replies offer a demo/);
	assert.doesNotMatch(JSON.stringify(f.prompts[1]), /applicableQuote/);
});

test("a generic thank-you cannot become the draft of a substantive notice, even on regeneration", async () => {
	const text = "Hello Fin,\n\nThanks for your message.";
	const f = fixture([reply("Hello Fin, Thanks for your message."), reply(text), reply(text), reply(text), reply(text), reply(text)]);
	const input = { ...draftInput, thread: [{ ...thread[0]!, senderName: "Fin", subject: "Billing support", body: "Your renewal was charged to the old card. The default card on file is for future renewals." }] };
	await assert.rejects(makeDraft(f.env, input), UnsupportedDraft);
	await assert.rejects(makeDraft(f.env, { ...input, request: { ...input.request, regeneration: { id: crypto.randomUUID(), previous: text } } }), UnsupportedDraft);
});
