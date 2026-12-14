import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { globSync } from "node:fs";
import { messageTrust } from "../../shared/message-classification.ts";
import { classifyMessage } from "../lib/classify-message.ts";
import { sqlStorage } from "../testing/sqlite-migrations.test.ts";
import { apply } from "./commands.ts";
import { readConversationLedger } from "./conversation-ledger.ts";
import { applyMigrations, mailboxMigrations } from "./migrations.ts";

test("the projection records the classification once and the read paths use it", () => {
	const db = new DatabaseSync(":memory:");
	const sql = sqlStorage(db);
	applyMigrations(sql, mailboxMigrations);
	const id = "one";
	const sender = "fake@appearance.example";
	const subject = "Facebook Notification: claim the blue badge";
	const classification = JSON.stringify(classifyMessage({ sender, subject }));
	sql.exec("INSERT INTO emails (id, folder_id, sender, subject, body, date, classification) VALUES (?, 'inbox', ?, ?, ?, ?, ?)",
		id, sender, subject, "Can you verify your account?", "2026-03-01", classification);
	apply(sql, { actor: { kind: "system" }, conversationIds: [id], command: { kind: "arrive", emailId: id, arrival: "junk" } });
	sql.exec("UPDATE emails SET subject = 'Hello', raw_headers = '[]' WHERE id = ?", id);
	const stored = sql.exec<{ classification: string }>("SELECT classification FROM emails WHERE id = ?", id).one();
	assert.equal(stored.classification, classification);
	assert.equal(messageTrust(stored), "suspected_phishing");
	assert.deepEqual(readConversationLedger(sql, id)?.asks, []);
	db.close();
});

test("ledger projects arrival, resolves a cited promise on delivery, and drops deleted evidence", () => {
	const db = new DatabaseSync(":memory:");
	const sql = sqlStorage(db);
	applyMigrations(sql, mailboxMigrations);
	const conversationId = "room";
	const add = (id: string, day: string, sender: string, recipient: string, body: string, ours: boolean) => {
		const classification = JSON.stringify(classifyMessage({ sender, subject: "Production", body }, ours));
		sql.exec(`INSERT INTO emails (id, thread_id, folder_id, sender, recipient, subject, body, date, classification)
			VALUES (?, ?, ?, ?, ?, 'Production', ?, ?, ?)`, id, conversationId, ours ? "sent" : "inbox", sender, recipient, body, "2026-03-" + day, classification);
		apply(sql, { actor: { kind: "system" }, mailboxAddress: "crew@example.com", conversationIds: [conversationId],
			command: { kind: "arrive", emailId: id, arrival: ours ? "sent" : "received" } });
	};
	add("ask", "01", "client@example.com", "crew@example.com", "Can you share the signed production estimate?", false);
	add("promise", "02", "crew@example.com", "client@example.com", "I’ll send the signed production estimate by March 6.", true);
	add("answer", "06", "crew@example.com", "client@example.com", "I attached the signed production estimate.", true);
	const ledger = readConversationLedger(sql, conversationId)!;
	assert.equal(ledger.mailbox, "crew@example.com");
	assert.equal(ledger.asks[0]?.status, "fulfilled");
	assert.equal(ledger.commitments[0]?.status, "fulfilled");
	assert.equal(ledger.commitments[0]?.resolvedBy?.messageId, "answer");
	assert.deepEqual(ledger.dates.map(({ at, source }) => [at, source.messageId, source.text]), [["2026-03-06", "promise", "March 6"]]);
	sql.exec("DELETE FROM emails WHERE id = 'answer'");
	apply(sql, { actor: { kind: "system" }, conversationIds: [conversationId], command: { kind: "settle", reason: "message" } });
	assert.equal(readConversationLedger(sql, conversationId)?.commitments[0]?.status, "open");
	db.close();
});

test("runtime readers cannot import the previous message re-decision functions", () => {
	const files = ["app", "shared", "workers"].flatMap((dir) => globSync(`${dir}/**/*.{tsx,ts}`));
	const old = /from ["'][^"']*(?:mail-signals|account-notice|ai\/labels)\.ts["']|\b(?:isMachineMail|rulePeopleLabel|listSenderTrust|senderVerified|screenFirstContacts|companyFromDomain|companyOf)\s*\(/;
	const offenders = files.filter((file) => !file.endsWith(".test.ts") && old.test(readFileSync(file, "utf8")));
	assert.deepEqual(offenders, []);
});

test("the alarm works through the understanding backfill a chunk at a time, each chunk one transaction", async () => {
	const { callIsInsideTransaction, mailboxDOSource, parseTypescriptSource } = await import("../testing/typescript-source.ts");
	assert.equal(callIsInsideTransaction(parseTypescriptSource(mailboxDOSource(), "index.ts"), "alarm", "backfillMessageUnderstanding"), true);
});
