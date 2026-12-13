import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { AutomationRulesSql } from "./index.ts";
import { readAutomationDryRunContexts, readAutomationPlanningContext } from "./mailbox-runtime.ts";

function fixture() {
	const database = new DatabaseSync(":memory:");
	database.exec(`
		CREATE TABLE emails (
		 id TEXT PRIMARY KEY, folder_id TEXT NOT NULL, thread_id TEXT, sender TEXT, subject TEXT,
		 date TEXT, recipient_memory_origin TEXT
		);
		CREATE TABLE conversation_state (conversation_id TEXT PRIMARY KEY, place TEXT NOT NULL);
		CREATE TABLE attachments (
		 id TEXT PRIMARY KEY, email_id TEXT NOT NULL, filename TEXT NOT NULL, disposition TEXT
		);
	`);
	const sql: AutomationRulesSql = {
		exec<T extends Record<string, ArrayBuffer | string | number | null>>(
			query: string,
			...bindings: (ArrayBuffer | string | number | null)[]
		) {
			assert.ok(bindings.length <= 100, `query exceeded Cloudflare's 100-bind limit: ${bindings.length}`);
			return database.prepare(query).all(...bindings) as T[];
		},
	};
	return { database, sql };
}

test("a rule acts only while the message's conversation is in the Inbox", () => {
	const { database, sql } = fixture();
	database.exec(`
		INSERT INTO emails VALUES
		 ('m1', 'inbox', 'thread-1', 'Sender@Example.com', 'Invoice', '2026-07-12T10:00:00.000Z', 'live_inbound'),
		 ('m2', 'inbox', 'thread-1', 'sender@example.com', 'Re: Invoice', '2026-07-12T10:01:00.000Z', 'live_inbound');
		INSERT INTO attachments VALUES ('a1', 'm1', 'diagram.png', 'inline');
		INSERT INTO conversation_state VALUES ('thread-1', 'inbox');
	`);
	const context = readAutomationPlanningContext(sql, "m1");
	assert.ok(context);
	assert.deepEqual(context.snapshot.attachments, [
		{ filename: "diagram.png", disposition: "inline" },
	]);
	assert.equal(context.inInbox, true);
	database.exec("UPDATE conversation_state SET place = 'done'");
	assert.equal(readAutomationPlanningContext(sql, "m1")?.inInbox, false);
	database.close();
});

test("dry-run candidates are newest live inbound Messages from only the last thirty days", () => {
	const { database, sql } = fixture();
	database.exec(`
		INSERT INTO emails VALUES
		 ('newer', 'inbox', NULL, 'a@example.com', 'Newer', '2026-07-12T10:00:00.000Z', 'live_inbound'),
		 ('older', 'inbox', NULL, 'b@example.com', 'Older', '2026-07-11T10:00:00.000Z', 'live_inbound'),
		 ('imported', 'inbox', NULL, 'c@example.com', 'Imported', '2026-07-12T11:00:00.000Z', 'admin_import'),
		 ('expired', 'inbox', NULL, 'd@example.com', 'Expired', '2026-05-01T10:00:00.000Z', 'live_inbound');
		INSERT INTO conversation_state VALUES ('newer', 'inbox'), ('older', 'done'), ('imported', 'inbox'), ('expired', 'inbox');
	`);
	const contexts = readAutomationDryRunContexts(sql, Date.parse("2026-07-12T12:00:00.000Z"));
	assert.deepEqual(contexts.map((context) => context.snapshot.messageId), ["newer", "older"]);
	assert.equal(contexts[0]?.inInbox, true);
	assert.equal(contexts[1]?.inInbox, false);
	const selected = readAutomationDryRunContexts(sql, Date.parse("2026-07-12T12:00:00.000Z"), ["expired", "imported", "missing"]);
	assert.deepEqual(selected.map((context) => context.snapshot.messageId), ["expired", "imported"], "a selection is checked whatever its age");
	database.close();
});
