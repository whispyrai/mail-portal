import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import type { Env } from "../../types.ts";
import { readOwnSentWriting } from "./writing.ts";
import { neuronCount, neuronMicros } from "./model-rates.ts";
import { readAiUsage, recordVectorize } from "./projection.ts";
import { fixture, mailboxId, thread } from "./writing-fixture.test.ts";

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
	const f = fixture(["translated"]);
	const { translateMessage } = await import("./conversation.ts");
	await translateMessage(f.env, mailboxId, thread[0]!);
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
	const { readDraftThread: threadFrom } = await import("./prepare-draft.ts");
	const stub = {
		async getThreadWritingRows() { return []; },
		async getEmail() { return { id: "one", folder_id: "sent", sender: mailboxId,
			body: "<p>New reply</p><blockquote>Old terms</blockquote>", attachments: [{ filename: "Brief.pdf" }] }; },
	};
	const [message] = await threadFrom(stub as Parameters<typeof threadFrom>[0], "one");
	assert.equal(message?.body, "New reply");
	assert.equal(message?.folderId, "sent");
	assert.deepEqual(message?.attachmentNames, ["Brief.pdf"]);
});

test("thread writing evidence associates file attachments with their own message", async () => {
	const { readDraftThread: threadFrom } = await import("./prepare-draft.ts");
	const stub = {
		async getThreadWritingRows() { return [{ id: "one", sent_by: "writer" }, { id: "two" }]; },
		async getThreadEmails() {
			return [{ id: "two", attachments: [{ filename: "Costs.xlsx" }, { filename: "logo.png", disposition: "inline" }] },
				{ id: "one", attachments: [{ filename: "Brief.pdf" }] }];
		},
	};
	const [first, second] = await threadFrom(stub as Parameters<typeof threadFrom>[0], "one");
	assert.equal(first?.authored, true);
	assert.deepEqual(first?.attachmentNames, ["Brief.pdf"]);
	assert.deepEqual(second?.attachmentNames, ["Costs.xlsx"]);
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

test("signature suggestion requires the same closing on different authored threads", async () => {
	const { extractSentSignature } = await import("./writing.ts");
	const make = (id: string, threadId: string, body: string) => ({ id, threadId, body, subject: "", recipients: "" });
	const first = make("1", "x", "Here is the brief.\n\nBest,\nZeyad\nWhispyr");
	assert.equal(extractSentSignature([first, { ...first, id: "2" }]), "");
	assert.equal(extractSentSignature([first, make("2", "y", "Are you free tomorrow?\n\nBest,\nZeyad\nWhispyr")]), "Best,\nZeyad\nWhispyr");
});

test("Outlook inline quotes cannot become evidence from the current sender", async () => {
	const { mailWritingText } = await import("./writing.ts");
	assert.equal(mailWritingText(
		"Could you confirm the date?\n\nFrom: Rep <rep@example.com>\nSent: Thursday\nTo: Buyer <buyer@example.com>\nWe can visit Friday.",
	), "Could you confirm the date?");
});

test("draft HTML keeps visible blank lines when editor paragraphs have no margins", async () => {
	const { draftBodyHtml } = await import("../email-helpers.ts");
	assert.equal(draftBodyHtml("Hi Alex,\n\nHere are the first steps.\nOne step per line.\n\nThanks for asking."),
		"<p>Hi Alex,</p><p>&nbsp;</p><p>Here are the first steps.<br>One step per line.</p><p>&nbsp;</p><p>Thanks for asking.</p>");
});

test("draft HTML renders structured owner blanks and preserves literal brackets", async () => {
	const { draftBodyHtml } = await import("../email-helpers.ts");
	const { parseOwnerBlanks } = await import("../../../shared/owner-blanks.ts");
	const draft = parseOwnerBlanks('🍞 [Breadfast]’s review is due {{date}}.\n\n<svg onload="bad()"> {{اسم المسؤول}}');
	assert.deepEqual(draft.ownerBlanks.map(({ start, end }) => draft.text.slice(start, end)), ["[date]", "[اسم المسؤول]"]);
	const html = draftBodyHtml(draft.text, draft.ownerBlanks);
	assert.match(html, /\[Breadfast\]’s review is due <span data-mail-owner-blank="date">date<\/span>/u);
	assert.match(html, /<span data-mail-owner-blank="اسم المسؤول">اسم المسؤول<\/span>/u);
	assert.match(html, /&lt;svg/u);
	assert.doesNotMatch(html, /<svg/u);
});
