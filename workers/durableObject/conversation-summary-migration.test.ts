import { classifyMessage } from "../lib/classify-message.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { applySqliteMigrations } from "../testing/sqlite-migrations.test.ts";
import { mailboxMigrations } from "./migrations.ts";

function mailbox() {
	const db = new DatabaseSync(":memory:");
	applySqliteMigrations(db, mailboxMigrations);
	return db;
}

function insert(db: DatabaseSync, row: Record<string, string | number | null>) {
	const classification = classifyMessage({ sender: String(row.sender ?? "person@example.com"), subject: String(row.subject ?? ""),
		body: String(row.body ?? ""), rawHeaders: typeof row.raw_headers === "string" ? row.raw_headers : null }, row.folder_id !== "inbox");
	const stored = { ...row, classification: JSON.stringify(classification),
		category: classification.kind === "person" ? "people" : "updates" };
	const columns = Object.keys(stored);
	db.prepare(`INSERT INTO emails (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`).run(...Object.values(stored));
}

const summary = (db: DatabaseSync, folder: string) =>
	db.prepare("SELECT conversation_id, latest_email_id, message_count, unread_count, category FROM conversation_folders WHERE folder_id = ? ORDER BY latest_at DESC").all(folder);

test("a conversation whose subject changed is one row with every message counted", () => {
	const db = mailbox();
	insert(db, { id: "a1", folder_id: "inbox", subject: "Budget", thread_id: "t1", date: "2026-01-01T00:00:00Z", read: 1, recipient_memory_origin: "live_inbound" });
	insert(db, { id: "a2", folder_id: "inbox", subject: "Budget (revised)", thread_id: "t1", date: "2026-01-02T00:00:00Z", read: 0, recipient_memory_origin: "live_inbound" });
	insert(db, { id: "a3", folder_id: "sent", subject: "Re: Budget (revised)", thread_id: "t1", date: "2026-01-03T00:00:00Z", read: 1, recipient_memory_origin: "accepted_outbound" });
	assert.deepEqual(summary(db, "inbox").map((row) => ({ ...row })), [{ conversation_id: "t1", latest_email_id: "a2", message_count: 2, unread_count: 1, category: "people" }]);
	const conversation = { ...db.prepare("SELECT message_count, unread_count, latest_folder_id FROM conversations WHERE id = 't1'").get() };
	assert.deepEqual(conversation, { message_count: 3, unread_count: 1, latest_folder_id: "sent" });

	db.prepare("UPDATE emails SET read = 1 WHERE id = 'a2'").run();
	assert.deepEqual(summary(db, "inbox").map((row) => ({ ...row })), [{ conversation_id: "t1", latest_email_id: "a2", message_count: 2, unread_count: 0, category: "people" }]);
	db.prepare("DELETE FROM emails WHERE thread_id = 't1'").run();
	assert.equal(summary(db, "inbox").length, 0);
	assert.equal(db.prepare("SELECT COUNT(*) AS n FROM conversations").get()?.n, 0);
});

test("the newest incoming message determines whether an inbox conversation is People or Updates", () => {
	const db = mailbox();
	insert(db, { id: "n1", folder_id: "inbox", sender: "news@shop.example", thread_id: "n", date: "2026-01-01", recipient_memory_origin: "live_inbound", raw_headers: JSON.stringify([{ key: "list-unsubscribe", value: "<mailto:x@y>" }]) });
	insert(db, { id: "m1", folder_id: "inbox", sender: "no-reply@bank.example", thread_id: "m", date: "2026-01-01", recipient_memory_origin: "live_inbound", raw_headers: "[]" });
	insert(db, { id: "p1", folder_id: "inbox", sender: "omar@studio.example", thread_id: "p", date: "2026-01-01", recipient_memory_origin: "live_inbound", raw_headers: JSON.stringify([{ key: "precedence", value: "normal" }]) });
	const categories = Object.fromEntries(db.prepare("SELECT id, category FROM conversations").all().map((row) => [row.id, row.category]));
	assert.deepEqual(categories, { m: "updates", n: "updates", p: "people" });

	insert(db, { id: "n2", folder_id: "sent", sender: "me@wiserchat.ai", thread_id: "n", date: "2026-01-02", recipient_memory_origin: "accepted_outbound" });
	const inboxCategory = () => db.prepare("SELECT category FROM conversation_folders WHERE conversation_id = 'n' AND folder_id = 'inbox'").get()?.category;
	assert.equal(inboxCategory(), "updates");
	insert(db, { id: "n3", folder_id: "inbox", sender: "mona@shop.example", thread_id: "n", date: "2026-01-03", recipient_memory_origin: "live_inbound" });
	assert.equal(inboxCategory(), "people");
});

test("search finds words in subject, people, body and attachment names, and forgets deleted mail", () => {
	const db = mailbox();
	insert(db, { id: "s1", folder_id: "inbox", subject: "Ramadan quote", sender: "mona@brand.example", recipient: "me@wiserchat.ai", body: "<p>عرض سعر للحملة</p>", date: "2026-01-01" });
	db.prepare("INSERT INTO attachments (id, email_id, filename, mimetype, size) VALUES ('x1', 's1', 'contract-final.pdf', 'application/pdf', 1)").run();
	const hits = (query: string) => db.prepare("SELECT d.email_id AS id FROM emails_fts JOIN email_search_docs d ON d.doc = emails_fts.rowid WHERE emails_fts MATCH ?").all(query).map((row) => row.id);
	assert.deepEqual(hits("ramadan"), ["s1"]);
	assert.deepEqual(hits('sender : "mona brand"'), ["s1"]);
	assert.deepEqual(hits('"حمله" *'), ["s1"]);
	assert.deepEqual(hits('files : "contract"*'), ["s1"]);
	db.prepare("UPDATE emails SET subject = 'Eid quote' WHERE id = 's1'").run();
	assert.deepEqual(hits("ramadan"), []);
	db.prepare("DELETE FROM emails WHERE id = 's1'").run();
	assert.deepEqual(hits("eid"), []);
});

test("an accepted reply moves the Inbox row without changing its inbound representative, a draft does not", () => {
	const db = mailbox();
	insert(db, { id: "in", thread_id: "one", folder_id: "inbox", date: "2026-01-01", read: 0 });
	insert(db, { id: "other", thread_id: "two", folder_id: "inbox", date: "2026-01-02", read: 1 });
	insert(db, { id: "draft", thread_id: "one", folder_id: "draft", date: "2026-01-04", read: 1 });
	assert.equal(summary(db, "inbox")[0]?.conversation_id, "two");
	insert(db, { id: "sent", thread_id: "one", folder_id: "sent", date: "2026-01-03", read: 1 });
	assert.deepEqual({ ...summary(db, "inbox")[0] }, {
		conversation_id: "one", latest_email_id: "in", message_count: 1, unread_count: 1, category: "people",
	});
	assert.equal(db.prepare("SELECT latest_at FROM conversation_folders WHERE folder_id = 'inbox' AND conversation_id = 'one'").get()?.latest_at, "2026-01-03");
	db.prepare("DELETE FROM emails WHERE id = 'sent'").run();
	assert.equal(summary(db, "inbox")[0]?.conversation_id, "two");
});
