import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import type { Env } from "../../types.ts";
import { mailboxMigrations } from "../../durableObject/migrations.ts";
import { applySqliteMigrations } from "../../testing/sqlite-migrations.test.ts";
import { sqliteD1 } from "./sqlite-d1.mjs";
import { liveAiLabelSql, processAiLabelQueue } from "./labels.ts";

async function world(responses: string[]) {
	const mailbox = new DatabaseSync(":memory:");
	applySqliteMigrations(mailbox, mailboxMigrations);
	const sql = {
		exec(query: string, ...params: unknown[]) {
			const rows = mailbox.prepare(query).all(...(params as never[]));
			return { toArray: () => rows, one: () => rows[0] };
		},
	} as unknown as SqlStorage;
	const ledger = new DatabaseSync(":memory:");
	ledger.exec(await readFile(new URL("../../../migrations/0004_create_ai_cost_controls.sql", import.meta.url), "utf8"));
	ledger.exec(await readFile(new URL("../../../migrations/0018_add_ai_usage_neurons.sql", import.meta.url), "utf8"));
	let calls = 0;
	const env = {
		BRAND: "whispyr", DB: sqliteD1(ledger),
		AI: { async run() { return { response: responses[calls++], usage: { prompt_tokens: 120, completion_tokens: 12 } }; } },
	} as unknown as Env;
	const insert = (row: Record<string, string>) =>
		mailbox.prepare(`INSERT INTO emails (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`).run(...Object.values(row));
	const label = (id: string) => mailbox.prepare("SELECT ai_label FROM conversations WHERE id = ?").get(id)?.ai_label ?? null;
	return { sql, env, insert, label, calls: () => calls, mailbox };
}

test("live People mail is labelled by the alarm; imports and Updates never pay for a label", async () => {
	const w = await world(["needs_reply\nThey asked for a demo slot.", "waiting\nWe asked them to confirm."]);
	w.insert({ id: "in1", folder_id: "inbox", thread_id: "t1", sender: "lead@prospect.example", subject: "Demo", body: "<p>Monday is open.</p>", date: "2026-01-01", recipient_memory_origin: "live_inbound" });
	w.insert({ id: "old", folder_id: "inbox", thread_id: "t2", sender: "lead@prospect.example", subject: "Old", body: "Hello", date: "2025-01-01", recipient_memory_origin: "admin_import" });
	w.insert({ id: "news", folder_id: "inbox", thread_id: "t3", sender: "no-reply@shop.example", subject: "Sale", body: "Sale", date: "2026-01-01", recipient_memory_origin: "live_inbound", raw_headers: "[]" });

	const drafts: string[][] = [];
	const warmDraft = (conversationId: string, messageId: string) => drafts.push([conversationId, messageId]);
	assert.equal(await processAiLabelQueue(w.env, w.sql, "rep@whispyr.example", undefined, warmDraft), false);
	assert.deepEqual(drafts, [["t1", "in1"]]);
	assert.equal(w.label("t1"), "needs_reply");
	assert.equal(w.label("t2"), "fyi");
	assert.equal(w.label("t3"), null);
	assert.equal(w.calls(), 1);

	w.insert({ id: "draft", folder_id: "draft", thread_id: "t1", sender: "rep@whispyr.example", subject: "Re: Demo?", body: "Does Tuesday work?", date: "2026-01-02" });
	assert.equal(w.label("t1"), "needs_reply");
	w.insert({ id: "out1", folder_id: "sent", thread_id: "t1", sender: "rep@whispyr.example", subject: "Re: Demo?", body: "Does Tuesday work?", date: "2026-01-03", recipient_memory_origin: "accepted_outbound" });
	assert.equal(w.label("t1"), "waiting");
	assert.equal(await processAiLabelQueue(w.env, w.sql, "rep@whispyr.example", undefined, warmDraft), false);
	assert.deepEqual(drafts, [["t1", "in1"]]);
	assert.equal(w.label("t1"), "waiting");
	assert.equal(w.calls(), 1);
});

test("historical automation goes to Updates while imported buyer questions get Needs Reply", async () => {
	const w = await world([]);
	w.insert({ id: "1", folder_id: "inbox", thread_id: "reminder", sender: "projects@whispyrcrm.com",
		subject: "Don’t forget to check in", date: "2026-01-01", recipient_memory_origin: "admin_import" });
	w.insert({ id: "2", folder_id: "inbox", thread_id: "buyer", sender: "buyer@example.com",
		subject: "مساء الخير", body: "ممكن تفاصيل الشقة؟", date: "2026-01-01", recipient_memory_origin: "admin_import" });
	assert.equal(w.label("reminder"), null);
	assert.equal(w.sql.exec<{category: string}>("SELECT category FROM conversations WHERE id='reminder'").one().category, "updates");
	assert.equal(w.label("buyer"), "needs_reply");
	assert.equal(w.calls(), 0);
});

test("a reply on its way out of the Outbox answers Needs Reply at once; Undo and a failed send give it back", async () => {
	const w = await world(["needs_reply\nThey asked for a meeting."]);
	w.insert({ id: "in1", folder_id: "inbox", thread_id: "t1", sender: "lead@prospect.example", subject: "Demo", body: "Can we meet on Monday?", date: "2026-01-01", recipient_memory_origin: "live_inbound" });
	await processAiLabelQueue(w.env, w.sql, "rep@whispyr.example");
	const live = () => w.mailbox.prepare(`SELECT ${liveAiLabelSql("c.id")} AS label FROM conversations c WHERE c.id = 't1'`).get()?.label;
	assert.equal(live(), "needs_reply");

	w.insert({ id: "reply", folder_id: "outbox", thread_id: "t1", sender: "rep@whispyr.example", subject: "Re: Demo", body: "Monday works.", date: "2026-01-02" });
	w.mailbox.prepare(`INSERT INTO outbound_deliveries (id, email_id, idempotency_key, kind, source, actor_kind, status, available_at, undo_until, created_at, updated_at)
		VALUES ('d1', 'reply', 'k1', 'reply', 'compose', 'user', 'queued', '2026-01-02', '2026-01-02', '2026-01-02', '2026-01-02')`).run();
	const status = (value: string) => w.mailbox.prepare("UPDATE outbound_deliveries SET status = ? WHERE id = 'd1'").run(value);
	assert.equal(live(), "waiting");
	assert.equal(w.label("t1"), "needs_reply", "the stored label waits for the reply to leave");
	status("sending");
	assert.equal(live(), "waiting");
	status("failed");
	assert.equal(live(), "needs_reply");
	status("queued");
	w.mailbox.prepare("UPDATE emails SET folder_id = '_cancelled_outbound' WHERE id = 'reply'").run();
	status("cancelled");
	assert.equal(live(), "needs_reply");
});
