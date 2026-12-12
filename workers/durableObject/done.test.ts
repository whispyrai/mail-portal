import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mailboxMigrations } from "./migrations.ts";
import { applySqliteMigrations } from "../testing/sqlite-migrations.test.ts";
import { DONE_ROWS_SQL, followMove, setConversationDone } from "./done.ts";

function mailbox() {
	const db = new DatabaseSync(":memory:");
	applySqliteMigrations(db, mailboxMigrations);
	const sql = {
		exec(query: string, ...params: unknown[]) {
			const rows = db.prepare(query).all(...(params as never[]));
			return { toArray: () => rows, one: () => rows[0] };
		},
	} as unknown as SqlStorage;
	const insert = db.prepare("INSERT INTO emails (id, thread_id, folder_id, date, sender, recipient, subject, body) VALUES (?, ?, ?, ?, ?, ?, 'Viewing', 'Is Sunday free?')");
	const folders = (thread: string) => db.prepare("SELECT id, folder_id FROM emails WHERE thread_id = ? ORDER BY id").all(thread).map((row) => `${row.id}:${row.folder_id}`);
	const dismissed = (thread: string) => db.prepare("SELECT follow_up_dismissed_at FROM conversations WHERE id = ?").get(thread)?.follow_up_dismissed_at ?? null;
	const done = () => db.prepare(DONE_ROWS_SQL).all().map((row) => row.conversation_id).sort();
	return { sql, insert, folders, dismissed, done };
}

test("Done clears a whole conversation from the Inbox and Waiting on Them; Move to Inbox puts both back", () => {
	const m = mailbox();
	m.insert.run("a1", "t", "inbox", "2026-12-01T10:00:00Z", "sara@buyers.example", "contact@x");
	m.insert.run("a2", "t", "sent", "2026-12-01T11:00:00Z", "contact@x", "sara@buyers.example");
	m.insert.run("a3", "t", "inbox", "2026-12-01T12:00:00Z", "sara@buyers.example", "contact@x");

	setConversationDone(m.sql, "t", true, "2026-12-02T00:00:00Z");
	assert.deepEqual(m.folders("t"), ["a1:archive", "a2:sent", "a3:archive"]);
	assert.equal(m.dismissed("t"), "2026-12-02T00:00:00Z");
	assert.deepEqual(m.done(), ["t"]);

	setConversationDone(m.sql, "t", false);
	assert.deepEqual(m.folders("t"), ["a1:inbox", "a2:sent", "a3:inbox"]);
	assert.equal(m.dismissed("t"), null);
	assert.deepEqual(m.done(), []);
});

test("a conversation of only what we sent, taken off Waiting on Them, is reachable from Done until we write again", () => {
	const m = mailbox();
	m.insert.run("s1", "w", "sent", "2026-12-01T10:00:00Z", "contact@x", "buyer@example.com");
	setConversationDone(m.sql, "w", true, "2026-12-02T00:00:00Z");
	assert.deepEqual(m.folders("w"), ["s1:sent"], "nothing of ours moves");
	assert.deepEqual(m.done(), ["w"]);

	m.insert.run("s2", "w", "sent", "2026-12-03T10:00:00Z", "contact@x", "buyer@example.com");
	assert.deepEqual(m.done(), [], "writing again puts it back on Waiting on Them");
});

test("Move to Inbox from Junk brings the conversation back", () => {
	const m = mailbox();
	m.insert.run("j1", "j", "spam", "2026-12-01T10:00:00Z", "lead@prospect.example", "contact@x");
	setConversationDone(m.sql, "j", false);
	assert.deepEqual(m.folders("j"), ["j1:inbox"]);
});

test("any move into Done clears Waiting on Them, and only a move from Done to the Inbox restores it", () => {
	const m = mailbox();
	m.insert.run("b1", "b", "inbox", "2026-12-01T10:00:00Z", "sara@buyers.example", "contact@x");
	followMove(m.sql, ["b1"], "inbox", "archive", "2026-12-02T00:00:00Z");
	assert.equal(m.dismissed("b"), "2026-12-02T00:00:00Z");
	followMove(m.sql, ["b1"], "archive", "trash");
	assert.equal(m.dismissed("b"), "2026-12-02T00:00:00Z");
	followMove(m.sql, ["b1"], "archive", "inbox");
	assert.equal(m.dismissed("b"), null);
});
