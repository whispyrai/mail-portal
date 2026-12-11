import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { readSentAnswers, type SentAnswerQuery } from "./sent-answers.ts";

test("past answers use earlier human Sent replies from the owner or the shared mailbox", () => {
	const db = new DatabaseSync(":memory:");
	try {
		db.exec(`
			CREATE TABLE emails (id TEXT, thread_id TEXT, subject TEXT, message_id TEXT, recipient TEXT,
				body TEXT, folder_id TEXT, sender TEXT, date TEXT, in_reply_to TEXT, recipient_memory_origin TEXT);
			CREATE TABLE outbound_deliveries (email_id TEXT, actor_kind TEXT, actor_id TEXT, kind TEXT, sent_at TEXT);
			CREATE TABLE email_search_docs (doc INTEGER PRIMARY KEY, email_id TEXT);
			CREATE VIRTUAL TABLE emails_fts USING fts5(subject, sender, recipients, body, files);
		`);
		const add = (id: string, value: string, overrides: Record<string, string | null> = {}) => {
			const row = {
				id, thread: id, subject: "Re: WhatsApp duplicate leads", message: id + "@example.com",
				recipient: "client@example.com", body: value, folder: "sent", sender: "sales@example.com",
				date: "2026-04-04T10:00:00Z", reply: "question@example.com", origin: "accepted_outbound", ...overrides,
			};
			db.prepare("INSERT INTO emails VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(...Object.values(row));
			db.prepare("INSERT INTO email_search_docs(email_id) VALUES (?)").run(id);
			db.prepare("INSERT INTO emails_fts(rowid, subject, body) SELECT doc, ?, ? FROM email_search_docs WHERE email_id = ?")
				.run(row.subject, row.body, id);
		};
		const deliver = (id: string, owner: string, kind = "user") => db.prepare(
			"INSERT INTO outbound_deliveries VALUES (?, ?, ?, 'reply', '2026-04-04T10:00:00Z')",
		).run(id, kind, owner);
		add("own", "WhatsApp duplicate leads keep the existing record. The original owner stays assigned.");
		deliver("own", "owner");
		add("teammate", "WhatsApp duplicate leads use the existing record.", { thread: "teammate-thread" });
		deliver("teammate", "teammate");
		add("copy", "WhatsApp duplicate leads use the existing record.", { thread: "teammate-thread" });
		deliver("copy", "teammate");
		add("imported", "WhatsApp leads that are duplicates stay on the existing record.", { origin: "admin_import" });
		add("future", "WhatsApp duplicate leads: future information.", { date: "2026-04-09T10:00:00Z", origin: "admin_import" });
		add("current", "WhatsApp duplicate leads: same conversation.", { origin: "admin_import" });
		add("other-box", "WhatsApp duplicate leads: private reply.", { sender: "other@example.com", origin: "admin_import" });
		add("inbox", "WhatsApp duplicate leads: external claim.", { folder: "inbox", origin: "admin_import" });
		add("practice", "WhatsApp duplicate leads: practice only.", { recipient: "sink@practice.invalid", origin: "admin_import" });
		add("quoted", "<p>Thanks for asking.</p><blockquote>WhatsApp duplicate leads: external claim.</blockquote>", { origin: "admin_import" });
		add("automated", "WhatsApp duplicate leads: rule output.");
		deliver("automated", "owner", "rule");

		const read = (input: SentAnswerQuery) => readSentAnswers({
			exec: (statement, ...params) => ({ toArray: () => db.prepare(statement).all(...params) }),
		} as SqlStorage, input);
		const query = { address: "sales@example.com", owner: "owner", threadId: "current", before: "2026-04-05T00:00:00Z",
			subject: "WhatsApp duplicate leads", body: "How do you handle duplicate WhatsApp leads?" };
		assert.deepEqual(new Set(read(query).map(({ excerpt }) => excerpt)), new Set([
			"WhatsApp duplicate leads keep the existing record. The original owner stays assigned.",
			"WhatsApp leads that are duplicates stay on the existing record.",
		]));
		assert.deepEqual(new Set(read({ ...query, owner: null }).map(({ excerpt }) => excerpt)), new Set([
			"WhatsApp duplicate leads keep the existing record. The original owner stays assigned.",
			"WhatsApp leads that are duplicates stay on the existing record.",
			"WhatsApp duplicate leads use the existing record.",
		]));
	} finally {
		db.close();
	}
});
