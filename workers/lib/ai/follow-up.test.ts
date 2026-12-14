import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mailboxMigrations } from "../../durableObject/migrations.ts";
import { classifyMessage } from "../classify-message.ts";
import { applySqliteMigrations, fileConversations } from "../../testing/sqlite-migrations.test.ts";
import { describeFollowUp, followUpResolvedSql, followUpWaitingSql } from "./follow-up.ts";

/** Conversations whose next move is theirs, as Waiting on Them lists them. */
const waiting = (db: DatabaseSync) => {
	fileConversations(db);
	return db.prepare("SELECT conversation_id FROM conversation_state WHERE place = 'inbox' AND owed = 'them' ORDER BY conversation_id").all().map((row) => row.conversation_id);
};

test("Follow Up uses the latest sent message and leaves out replies, bounces and machine reports", () => {
	const db = new DatabaseSync(":memory:");
	applySqliteMigrations(db, mailboxMigrations);
	const earlier = "2026-01-01T10:00:00Z";
	const later = "2026-01-02T10:00:00Z";
	const insert = db.prepare(`INSERT INTO emails (id, thread_id, folder_id, date, sender, recipient, subject, body)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
	const sent = (id: string, address: string, subject = "Sales outreach") =>
		insert.run(id, id, "sent", earlier, "rep@example.com", address, subject, "Hi Amanda,\nCan we talk?");
	sent("waiting", "amanda@example.org");
	sent("replied-elsewhere", "Ana Lee <ana@example.org>");
	sent("same-correspondent", "Ana Lee <ana@example.org>", "Different sales outreach");
	sent("multi", "Ana Lee <ana@example.org>, bad@example.org");
	sent("referenced", "alex@example.org");
	sent("auto-thread", "out@example.org");
	sent("responded", "prospect@example.org");
	sent("bounced", "invalid@example.org");
	sent("report", "engineers@example.com", "Weekly log report");
	sent("alert", "engineers@example.com", "Backend alert: repeated failures");
	sent("self", "REP@example.com");
	sent("connector", "dev@example.org", "Mail connector — live test");
	sent("inbound-test", "dev@example.org", "Inbound test Alex 1790108870");
	sent("support", "support@example.org", "A support question");
	sent("legacy", "support@vendor.example", "Billing question");
	const provider = "010b01a1979a54e9-c1438ee3-389c-4857-9b69-092a601a6aac-000000";
	db.prepare("UPDATE emails SET message_id = ? WHERE id = 'legacy'").run(provider);
	db.prepare("UPDATE emails SET message_id = 'ana-outreach@example.com' WHERE id = 'replied-elsewhere'").run();
	insert.run("support-reply", "support", "inbox", later, "support@example.org", "rep@example.com", "Re: A support question", "I fixed it.");
	db.prepare("UPDATE emails SET category = 'updates' WHERE id = 'support-reply'").run();
	insert.run("legacy-reply", "support-elsewhere", "inbox", later, "support@mail.vendor.example", "rep@example.com", "Re: Billing question", "The case is closed.");
	db.prepare("UPDATE emails SET in_reply_to = ? WHERE id = 'legacy-reply'").run(`${provider}@eu-west-2.amazonses.com`);
	insert.run("duplicate", "duplicate", "sent", "2026-01-01T09:00:00Z", "rep@example.com", "amanda@example.org", "Sales outreach", "Hi Amanda,\nCan we talk?");
	insert.run("draft", "waiting", "draft", later, "rep@example.com", "amanda@example.org", "Sales outreach", "Draft follow-up");
	insert.run("vacation", "waiting", "inbox", later, "amanda@example.org", "rep@example.com", "On vacation", "I am away until Monday.");
	db.prepare("UPDATE emails SET thread_id = 'other', raw_headers = ? WHERE id = 'vacation'").run(JSON.stringify([{ key: "Auto-Submitted", value: "auto-replied" }]));
	insert.run("unrelated", "other", "inbox", later, "ana@example.org", "rep@example.com", "Other project", "Different conversation.");
	db.prepare("UPDATE emails SET message_id = 'reference@example.com' WHERE id = 'referenced'").run();
	insert.run("newsletter", "other", "inbox", later, "amanda@example.org", "rep@example.com", "July newsletter", "The newsletter is ready.");
	db.prepare("UPDATE emails SET raw_headers = ? WHERE id = 'newsletter'").run(JSON.stringify([{ key: "List-Id", value: "updates" }]));
	insert.run("references-only", "other", "inbox", later, "alex@example.org", "rep@example.com", "Re: Sales outreach", "Let's discuss.");
	db.prepare("UPDATE emails SET email_references = ? WHERE id = 'references-only'").run(JSON.stringify(["older@example.com", "<reference@example.com>"]));
	insert.run("auto-subject", "auto-thread", "inbox", later, "out@example.org", "rep@example.com", "Re: Out of Office: Sales outreach", "I'm away.");
	insert.run("auto-header", "auto-thread", "inbox", later, "out@example.org", "rep@example.com", "Re: Sales outreach", "I'm away.");
	db.prepare("UPDATE emails SET raw_headers = ? WHERE id = 'auto-header'").run(JSON.stringify([{ key: "X-AutoResponse", value: "yes" }]));
	insert.run("partial-dsn", "multi", "inbox", later, "mailer-daemon@example.com", "rep@example.com", "Undeliverable", "Final-Recipient: rfc822; bad@example.org\r\n\r\nOriginal To: ana@example.org, bad@example.org");

	insert.run("reply", "responded", "inbox", later, "prospect@example.org", "rep@example.com", "Re: Sales outreach", "Yes.");
	insert.run("dsn", "delivery-failures", "inbox", later, "mailer-daemon@example.com", "rep@example.com",
		"Delivery Status Notification (Failure)", "An error occurred while trying to deliver the mail to the following recipients:\r\nFinal-Recipient: rfc822; <INVALID@example.org>\r\n");
	sent("unrelated-bounce", "invalid@example.org", "A different email");
	for (const row of db.prepare("SELECT id, sender, subject, body, raw_headers, folder_id FROM emails").all()) {
		const classification = classifyMessage({ sender: String(row.sender ?? ""), subject: String(row.subject ?? ""),
			body: String(row.body ?? ""), rawHeaders: typeof row.raw_headers === "string" ? row.raw_headers : null }, row.folder_id !== "inbox");
		db.prepare("UPDATE emails SET classification = ? WHERE id = ?").run(JSON.stringify(classification), row.id);
	}
	assert.deepEqual(waiting(db), ["auto-thread", "waiting"]);
	const resolved = db.prepare(`SELECT e.id FROM emails e WHERE folder_id='sent' AND
		${followUpResolvedSql("e", "e.thread_id")} ORDER BY id`).all().map(({ id }) => id);
	assert.deepEqual(resolved, ["bounced", "legacy", "multi", "referenced", "replied-elsewhere", "responded", "same-correspondent", "support", "unrelated-bounce"]);
	db.close();
});

test("Follow Up SQL fits the Durable Object expression depth of 100", () => {
	const db = new DatabaseSync(":memory:");
	applySqliteMigrations(db, mailboxMigrations);
	// node:sqlite allows depth 1000; 900 levels of NOT leave the Durable Object's 100.
	const prepareInDurableObject = (sql: string) => db.prepare(`SELECT ${"NOT ".repeat(900)}(${sql})`);
	prepareInDurableObject(`SELECT ${followUpWaitingSql("e", "e.thread_id")} FROM emails e`);
	db.close();
});

test("Follow Up derives the correspondent from To or the greeting, not the sender", () => {
	assert.deepEqual(describeFollowUp("Amanda Lee <amanda@brokerage.example>", "Hi Amanda,"), {
		follow_up_name: "Amanda Lee", follow_up_company: null,
	});
	assert.deepEqual(describeFollowUp("sales@example.org", "Hi Rocky Real Estate team,\n\nI'm reaching out"), {
		follow_up_name: "Rocky Real Estate", follow_up_company: null,
	});
});

test("a campaign copy is never waiting on a reply", () => {
	const db = new DatabaseSync(":memory:");
	applySqliteMigrations(db, mailboxMigrations);
	const at = "2026-01-01T10:00:00Z";
	const insert = db.prepare(`INSERT INTO emails (id, thread_id, folder_id, date, sender, recipient, subject, body) VALUES (?, ?, 'sent', ?, 'rep@example.com', ?, 'Viewings', 'Hi,\nWe now book viewings for you.')`);
	insert.run("personal", "personal", at, "amanda@example.org");
	insert.run("campaign", "campaign", at, "lead@example.org");
	const columns = db.prepare("PRAGMA table_info(outbound_deliveries)").all() as { name: string; notnull: number; dflt_value: unknown; pk: number }[];
	const values: Record<string, unknown> = { id: "d1", email_id: "campaign", idempotency_key: "k1", kind: "bulk" };
	for (const column of columns) if (column.notnull && column.dflt_value === null && !(column.name in values)) values[column.name] = /_at$|_until$/.test(column.name) ? at : column.name === "status" ? "sent" : column.name === "actor_kind" ? "user" : column.name === "source" ? "compose" : "x";
	db.prepare(`INSERT INTO outbound_deliveries (${Object.keys(values).join(", ")}) VALUES (${Object.keys(values).map(() => "?").join(", ")})`).run(...(Object.values(values) as string[]));
	assert.deepEqual(waiting(db), ["personal"]);
	db.close();
});

test("our closing message waits on nobody; one that sends something or asks still waits on them", () => {
	const db = new DatabaseSync(":memory:");
	applySqliteMigrations(db, mailboxMigrations);
	const insert = db.prepare(`INSERT INTO emails (id, thread_id, folder_id, date, sender, recipient, subject, body)
		VALUES (?, ?, 'sent', '2026-01-01T10:00:00Z', 'rep@example.com', ?, 'Our call', ?)`);
	const messages: [string, string][] = [
		["thanks", "Hi Amanda,\n\nThanks for your time today.\n\nBest regards,\nSam Lee\nBrand"],
		["welcome", "You're welcome!"],
		["confirmed", "Great, the call is confirmed for Monday at 10.\nBest,\nSam"],
		["arabic", "شكراً جزيلاً\nتحياتي"],
		["proposal", "Hi Amanda,\nPlease find our proposal below.\nBest regards,\nSam"],
		["question", "Thanks! Does Monday work for you?"],
		["file", "Thanks for the call."],
	];
	for (const [id, body] of messages) {
		insert.run(id, id, `${id}@example.org`, body);
		db.prepare("UPDATE emails SET classification = ? WHERE id = ?").run(JSON.stringify(classifyMessage({ sender: "rep@example.com", subject: "Our call", body }, true)), id);
	}
	db.prepare("INSERT INTO attachments (id, email_id, filename, mimetype, size, disposition) VALUES ('a1', 'file', 'quote.pdf', 'application/pdf', 10, 'attachment')").run();
	assert.deepEqual(waiting(db), ["file", "proposal", "question"]);
	db.close();
});
