import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { applySqliteMigrations } from "../testing/sqlite-migrations.test.ts";
import { draftOfAnotherSql } from "./draft-ownership.ts";
import { mailboxMigrations } from "./migrations.ts";

function sharedMailbox() {
	const db = new DatabaseSync(":memory:");
	applySqliteMigrations(db, mailboxMigrations);
	const email = (id: string, folder: string, sender: string, date: string) => db.prepare(
		"INSERT INTO emails (id, folder_id, thread_id, sender, subject, body, date) VALUES (?, ?, 't1', ?, 'Budget', 'Body', ?)",
	).run(id, folder, sender, date);
	const author = (id: string, kind: string, actor: string | null) => db.prepare(
		`INSERT INTO activity_events (id, actor_kind, actor_id, action, entity_type, entity_id, occurred_at)
		 VALUES (?, ?, ?, 'draft_created', 'email', ?, '2026-12-01')`,
	).run(`a-${id}`, kind, actor, id);
	email("in", "inbox", "mahmoud@example.com", "2026-12-01T09:00:00Z");
	email("hesham-draft", "draft", "team@example.com", "2026-12-01T10:00:00Z");
	author("hesham-draft", "user", "hesham");
	email("agent-draft", "draft", "team@example.com", "2026-12-01T11:00:00Z");
	author("agent-draft", "agent", null);
	const visible = (viewer: string | null) => db.prepare(
		`SELECT e.id FROM emails e WHERE NOT ${draftOfAnotherSql("e", "?1")} ORDER BY e.date`,
	).all(viewer).map((row) => row.id);
	return { visible };
}

test("on a shared mailbox a person's unsent draft is theirs; a draft no person wrote is everyone's", () => {
	const { visible } = sharedMailbox();
	assert.deepEqual(visible("hesham"), ["in", "hesham-draft", "agent-draft"]);
	assert.deepEqual(visible("ibrahem"), ["in", "agent-draft"], "Reply never finds Hesham's draft for ibrahem");
	assert.deepEqual(visible(null), ["in", "hesham-draft", "agent-draft"], "the mailbox's own work reads every draft");
});

test("upgrading queues a prepared reply for the newest conversations owed one, and only those", () => {
	const db = new DatabaseSync(":memory:");
	const before = mailboxMigrations.findIndex((migration) => migration.name === "56_prepared_reply_queue");
	applySqliteMigrations(db, mailboxMigrations.slice(0, before));
	const email = (id: string, thread: string, folder: string, sender: string, date: string) => db.prepare(
		"INSERT INTO emails (id, folder_id, thread_id, sender, subject, body, date, recipient_memory_origin) VALUES (?, ?, ?, ?, 'Hello', 'Can you send prices?', ?, 'admin_import')",
	).run(id, folder, thread, sender, date);
	email("sara-1", "sara", "inbox", "sara@example.com", "2026-12-01T09:00:00Z");
	email("kiran-1", "kiran", "inbox", "kiran@example.com", "2026-12-02T09:00:00Z");
	email("kiran-2", "kiran", "sent", "team@example.com", "2026-12-02T10:00:00Z");
	email("zeyad-1", "zeyad", "inbox", "zeyad@example.com", "2026-12-03T09:00:00Z");
	db.prepare("UPDATE conversations SET ai_label = 'needs_reply' WHERE id IN ('sara', 'zeyad')").run();
	applySqliteMigrations(db, mailboxMigrations);
	const queued = db.prepare("SELECT conversation_id, email_id FROM prepared_reply_queue ORDER BY queued_at DESC").all()
		.map((row) => [row.conversation_id, row.email_id]);
	assert.deepEqual(queued, [["zeyad", "zeyad-1"], ["sara", "sara-1"]], "Kiran was answered last, so nothing is prepared for it");
});
