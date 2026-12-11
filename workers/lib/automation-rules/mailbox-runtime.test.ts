import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type {
	AutomationActionPlan,
	AutomationRunClaim,
	AutomationRulesSql,
} from "./index.ts";
import {
	applyAutomationActionPlan,
	readAutomationDryRunContexts,
	readAutomationPlanningContext,
} from "./mailbox-runtime.ts";

function fixture() {
	const database = new DatabaseSync(":memory:");
	database.exec(`
		CREATE TABLE emails (
		 id TEXT PRIMARY KEY, folder_id TEXT NOT NULL, thread_id TEXT, sender TEXT, subject TEXT,
		 date TEXT, recipient_memory_origin TEXT, previous_folder_id TEXT, trashed_at TEXT
		);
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

test("planning context uses the exact current Inbox scope", () => {
	const { database, sql } = fixture();
	database.exec(`
		INSERT INTO emails VALUES
		 ('m1', 'inbox', 'thread-1', 'Sender@Example.com', 'Invoice', '2026-07-12T10:00:00.000Z', 'live_inbound', NULL, NULL),
		 ('m2', 'inbox', 'thread-1', 'sender@example.com', 'Re: Invoice', '2026-07-12T10:01:00.000Z', 'live_inbound', NULL, NULL);
		INSERT INTO attachments VALUES ('a1', 'm1', 'diagram.png', 'inline');
	`);
	const context = readAutomationPlanningContext(sql, "m1");
	assert.ok(context);
	assert.deepEqual(context.snapshot.attachments, [
		{ filename: "diagram.png", disposition: "inline" },
	]);
	assert.deepEqual(context.currentInboxScope, { conversationMessageIds: ["m1", "m2"] });
	database.close();
});

test("one finalized plan archives the Inbox conversation with attributed activity", () => {
	const { database, sql } = fixture();
	database.exec(`
		INSERT INTO emails VALUES
		 ('m1', 'inbox', 'thread-1', 'sender@example.com', 'Invoice', '2026-07-12T10:00:00.000Z', 'live_inbound', NULL, NULL),
		 ('m2', 'inbox', 'thread-1', 'sender@example.com', 'Re: Invoice', '2026-07-12T10:01:00.000Z', 'live_inbound', NULL, NULL);
	`);
	const context = readAutomationPlanningContext(sql, "m1");
	assert.ok(context);
	const claim = {
		id: "automation:m1",
		triggerMessageId: "m1",
		rulesetGeneration: 1,
		attemptCount: 1,
		leaseToken: "lease",
		leaseExpiresAt: "2026-07-12T10:05:00.000Z",
		rules: [],
	} satisfies AutomationRunClaim;
	const plan = {
		state: "applied",
		evaluatedCount: 1,
		matchedCount: 1,
		appliedCount: 1,
		stoppedByRuleId: null,
		move: { folderId: "archive", ruleId: "rule-move", ruleVersion: 4 },
		results: [],
	} satisfies AutomationActionPlan;
	const activity: unknown[] = [];
	applyAutomationActionPlan(sql, claim, context, plan, (item) => activity.push(item));

	assert.deepEqual(
		JSON.parse(JSON.stringify(
			database.prepare("SELECT id, folder_id FROM emails ORDER BY id").all(),
		)),
		[
			{ id: "m1", folder_id: "archive" },
			{ id: "m2", folder_id: "archive" },
		],
	);
	assert.deepEqual(
		(activity as Array<{ action: string; actor: { id: string } }>).map((item) => [
			item.action,
			item.actor.id,
		]),
		[["email_moved", "rule-move"]],
	);
	database.close();
});

test("dry-run candidates are newest live inbound Messages from only the last thirty days", () => {
	const { database, sql } = fixture();
	database.exec(`
		INSERT INTO emails VALUES
		 ('newer', 'inbox', NULL, 'a@example.com', 'Newer', '2026-07-12T10:00:00.000Z', 'live_inbound', NULL, NULL),
		 ('older', 'archive', NULL, 'b@example.com', 'Older', '2026-07-11T10:00:00.000Z', 'live_inbound', NULL, NULL),
		 ('imported', 'inbox', NULL, 'c@example.com', 'Imported', '2026-07-12T11:00:00.000Z', 'admin_import', NULL, NULL),
		 ('expired', 'inbox', NULL, 'd@example.com', 'Expired', '2026-05-01T10:00:00.000Z', 'live_inbound', NULL, NULL);
	`);
	const contexts = readAutomationDryRunContexts(sql, Date.parse("2026-07-12T12:00:00.000Z"));
	assert.deepEqual(contexts.map((context) => context.snapshot.messageId), ["newer", "older"]);
	assert.ok(contexts[0]?.currentInboxScope);
	assert.equal(contexts[1]?.currentInboxScope, null);
	const selected = readAutomationDryRunContexts(sql, Date.parse("2026-07-12T12:00:00.000Z"), ["expired", "imported", "missing"]);
	assert.deepEqual(selected.map((context) => context.snapshot.messageId), ["expired", "imported"], "a selection is checked whatever its age");
	database.close();
});

test("maximum Conversation action batch stays inside a bounded SQLite budget", (context) => {
	const { database, sql } = fixture();
	const insertedAt = "2026-07-12T10:00:00.000Z";
	const insertMessage = database.prepare(`
		INSERT INTO emails VALUES (?, 'inbox', 'thread-maximum', 'sender@example.com',
		 'Invoice', ?, 'live_inbound', NULL, NULL)
	`);
	for (let message = 0; message < 200; message += 1) {
		insertMessage.run(`maximum-${message}`, insertedAt);
	}
	const planning = readAutomationPlanningContext(sql, "maximum-0");
	assert.ok(planning);
	const claim = {
		id: "automation:maximum-0",
		triggerMessageId: "maximum-0",
		rulesetGeneration: 1,
		attemptCount: 1,
		leaseToken: "lease",
		leaseExpiresAt: "2026-07-12T10:05:00.000Z",
		rules: [],
	} satisfies AutomationRunClaim;
	const plan = {
		state: "applied",
		evaluatedCount: 1,
		matchedCount: 1,
		appliedCount: 1,
		stoppedByRuleId: null,
		move: { folderId: "archive", ruleId: "maximum-rule", ruleVersion: 1 },
		results: [],
	} satisfies AutomationActionPlan;
	const started = performance.now();
	applyAutomationActionPlan(sql, claim, planning, plan, () => undefined);
	const elapsedMs = performance.now() - started;
	assert.equal(
		database.prepare("SELECT COUNT(*) AS count FROM emails WHERE folder_id = 'archive'").get()?.count,
		200,
	);
	assert.ok(elapsedMs < 5_000, `maximum action batch took ${elapsedMs.toFixed(1)} ms`);
	context.diagnostic(`maximum Automation action batch: ${elapsedMs.toFixed(1)} ms`);
	database.close();
});
