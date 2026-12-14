import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { canMove, canUndo, inFlight, needsAttention, OPERATION_STATES, type Operation, type OperationState } from "../../shared/operation.ts";
import type { OutboundDeliveryStatus } from "../../shared/delivery-status.ts";
import { transitionDelivery, type DeliveryTransition } from "../lib/outbound-delivery-contract.ts";
import { applySqliteMigrations, sqlStorage } from "../testing/sqlite-migrations.test.ts";
import { mailboxMigrations } from "./migrations.ts";
import { campaignCopiesSql } from "./migrations-operations.ts";
import { linkResend, liveOperations, readOperation, recordOperation, settleAbandonedWork, syncCampaign } from "./operations.ts";
import { startBulkRuntime } from "../testing/bulk-do-runtime.ts";
import { campaignLine } from "../../app/lib/operation-copy.ts";

const MAILBOX = "team@example.com";
const T0 = "2026-12-13T10:00:00.000Z";
const NOW = Date.parse(T0);

function mailbox() {
	const db = new DatabaseSync(":memory:");
	applySqliteMigrations(db, mailboxMigrations);
	return { db, sql: sqlStorage(db) };
}

function deliver(db: DatabaseSync, id: string, status: OutboundDeliveryStatus, options: { kind?: string; key?: string; availableAt?: string } = {}) {
	db.prepare("INSERT INTO emails (id, folder_id, recipient, subject, thread_id) VALUES (?, 'outbox', 'rawan@example.com', 'Quote', ?)").run(`email-${id}`, `thread-${id}`);
	db.prepare(`INSERT INTO outbound_deliveries (id, email_id, idempotency_key, kind, source, actor_kind, actor_id, status, available_at, undo_until,
		last_error_code, created_at, updated_at) VALUES (?, ?, ?, ?, 'ui', 'user', 'user-1', ?, ?, ?, ?, ?, ?)`).run(
		id, `email-${id}`, options.key ?? `key-${id}`, options.kind ?? "compose", status, options.availableAt ?? T0, options.availableAt ?? T0,
		status === "failed" ? "ses_rejected" : null, T0, T0,
	);
}

const move = (db: DatabaseSync, id: string, status: OutboundDeliveryStatus, at = "2026-12-13T10:00:05.000Z") =>
	db.prepare("UPDATE outbound_deliveries SET status = ?, last_error_code = ?, updated_at = ? WHERE id = ?").run(status, status === "failed" ? "ses_rejected" : null, at, id);

const SEND_STATE: Record<OutboundDeliveryStatus, OperationState> = {
	queued: "queued", retrying: "queued", sending: "running", sent: "done", cancelled: "cancelled", failed: "failed", bounced: "failed", unknown: "failed",
};

test("an operation moves only along its legal transitions, the database refusing every other move", () => {
	const { db, sql } = mailbox();
	// A seeded walk over every pair, many times: the row ends where the contract says, and nowhere else.
	let seed = 7;
	const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
	for (let step = 0; step < 400; step++) {
		const from = OPERATION_STATES[Math.floor(random() * OPERATION_STATES.length)]!;
		const to = OPERATION_STATES[Math.floor(random() * OPERATION_STATES.length)]!;
		const id = `op-${step}`;
		recordOperation(sql, { id, kind: "draft", subject: { kind: "conversation", id: "c-1" }, state: from, actor: { kind: "user", id: "user-1" }, at: T0 });
		const attempt = () => db.prepare("UPDATE operations SET state = ?, error_code = ? WHERE id = ?").run(to, to === "failed" ? "timeout" : null, id);
		if (from === to || canMove(from, to)) attempt();
		else assert.throws(attempt, /legal transitions/, `${from} → ${to} must be refused`);
		assert.equal(readOperation(sql, MAILBOX, id)!.state, from === to || canMove(from, to) ? to : from);
	}
	// A failed row always says why; nothing else carries a reason.
	assert.throws(() => db.prepare("UPDATE operations SET error_code = NULL WHERE state = 'failed'").run(), /CHECK/);
});

test("a draft or Brief whose worker died fails after two minutes; a send and a fresh draft are left alone", () => {
	const { db, sql } = mailbox();
	const at = (ms: number) => new Date(Date.parse(T0) + ms).toISOString();
	recordOperation(sql, { id: "dead", kind: "draft", subject: { kind: "conversation", id: "c-1" }, state: "running", actor: { kind: "user", id: "user-1" }, at: T0 });
	recordOperation(sql, { id: "brief", kind: "brief", subject: { kind: "conversation", id: "c-2" }, state: "queued", actor: { kind: "user", id: "user-1" }, at: T0 });
	recordOperation(sql, { id: "fresh", kind: "draft", subject: { kind: "conversation", id: "c-3" }, state: "running", actor: { kind: "user", id: "user-1" }, at: at(100_000) });
	deliver(db, "compose", "sending", { kind: "compose" });
	settleAbandonedWork(sql, Date.parse(T0) + 130_000);
	assert.deepEqual(["dead", "brief", "fresh", "compose"].map((id) => readOperation(sql, MAILBOX, id)!.state), ["failed", "failed", "running", "running"]);
	assert.deepEqual(readOperation(sql, MAILBOX, "dead")!.error, { code: "unavailable", retryable: true });
});

test("every send is an operation from the moment it is queued", () => {
	const { db, sql } = mailbox();
	for (const kind of ["compose", "reply", "forward"]) deliver(db, kind, "queued", { kind, availableAt: "2026-12-13T10:00:10.000Z" });
	for (const kind of ["compose", "reply", "forward"]) {
		const operation = readOperation(sql, MAILBOX, kind)!;
		assert.equal(operation.kind, "send");
		assert.equal(operation.state, "queued");
		assert.equal(operation.emailId, `email-${kind}`);
		assert.equal(operation.subject.id, `thread-${kind}`);
		assert.equal(operation.deadlineAt, "2026-12-13T10:00:10.000Z");
		assert.equal(canUndo(operation, NOW), true);
	}
	// Each change reaches the app through the live feed.
	assert.equal(db.prepare("SELECT COUNT(*) AS n FROM mailbox_changes WHERE resource = 'operation'").get()!.n, 3);
});

test("every move a delivery can make is a legal move of its operation", () => {
	const transitions: DeliveryTransition[] = ["start_sending", "provider_accepted", "provider_bounced", "schedule_retry", "retry_ready",
		"exhaust_retries", "definitive_failure", "ambiguous_outcome", "lease_expired", "cancel", "retry_failed", "force_retry_unknown"];
	const statuses = Object.keys(SEND_STATE) as OutboundDeliveryStatus[];
	const moves = statuses.flatMap((from) => transitions.flatMap((transition) => {
		try { return [[from, transitionDelivery(from, transition)] as const]; } catch { return []; }
	}));
	// Outside the table: cancelling a retry restores the failure it retried, and provider evidence can prove a failure was delivered.
	moves.push(["queued", "failed"], ["queued", "unknown"], ["retrying", "failed"], ["retrying", "unknown"],
		["failed", "sent"], ["unknown", "sent"], ["bounced", "sent"]);
	const { db, sql } = mailbox();
	moves.forEach(([from, to], index) => {
		const id = `d-${index}`;
		deliver(db, id, from);
		assert.doesNotThrow(() => move(db, id, to), `${from} → ${to}`);
		assert.equal(readOperation(sql, MAILBOX, id)!.state, SEND_STATE[to], `${from} → ${to}`);
	});
});

test("a reload during the Undo window keeps Undo, and a cancelled send can never go", () => {
	const { db, sql } = mailbox();
	deliver(db, "send-1", "queued", { availableAt: "2026-12-13T10:00:10.000Z" });
	// A reload reads the mailbox's live operations afresh: the send is there once, Undo still open.
	for (const at of [NOW, NOW + 3_000, NOW + 9_000]) {
		const live = liveOperations(sql, MAILBOX, at).filter((operation) => operation.id === "send-1");
		assert.equal(live.length, 1);
		assert.equal(canUndo(live[0]!, at), true);
	}
	assert.equal(canUndo(readOperation(sql, MAILBOX, "send-1")!, NOW + 10_000), false);
	// The same delivery written again is the same operation.
	db.prepare("INSERT OR IGNORE INTO outbound_deliveries SELECT * FROM outbound_deliveries WHERE id = 'send-1'").run();
	assert.equal(db.prepare("SELECT COUNT(*) AS n FROM operations WHERE email_id = 'email-send-1'").get()!.n, 1);
	move(db, "send-1", "cancelled");
	const cancelled = liveOperations(sql, MAILBOX, NOW + 4_000).find((operation) => operation.id === "send-1")!;
	assert.equal(cancelled.state, "cancelled");
	assert.equal(canUndo(cancelled, NOW + 4_000), false);
	for (const status of ["queued", "sending", "sent"] as const) {
		assert.throws(() => move(db, "send-1", status), /legal transitions/, `cancelled → ${status}`);
	}
});

test("fix and resend ends in exactly one truthful state", () => {
	const { db, sql } = mailbox();
	const attention = () => liveOperations(sql, MAILBOX, NOW).filter((operation) => operation.kind === "send" && needsAttention(operation)).map((operation) => operation.id);
	deliver(db, "first", "sending");
	move(db, "first", "bounced");
	assert.deepEqual(attention(), ["first"]);

	deliver(db, "resend", "queued");
	linkResend(sql, "first", "resend");
	const original = readOperation(sql, MAILBOX, "first")!;
	assert.equal(original.state, "failed", "the first copy's own outcome stays as it was");
	assert.equal(original.resentAs, "resend");
	assert.deepEqual(attention(), [], "while the resend goes, nothing says Couldn't deliver");

	move(db, "resend", "sending");
	move(db, "resend", "sent");
	assert.deepEqual(attention(), []);
	assert.equal(readOperation(sql, MAILBOX, "resend")!.state, "done");

	// A resend that fails is the one failure shown; a resend undone gives the first failure back.
	deliver(db, "second", "sending");
	move(db, "second", "failed");
	deliver(db, "again", "queued");
	linkResend(sql, "second", "again");
	move(db, "again", "sending");
	move(db, "again", "failed");
	assert.deepEqual(attention(), ["again"]);
	deliver(db, "third", "sending");
	move(db, "third", "bounced");
	deliver(db, "undone", "queued");
	linkResend(sql, "third", "undone");
	assert.deepEqual(attention().sort(), ["again"]);
	move(db, "undone", "cancelled");
	assert.deepEqual(attention().sort(), ["again", "third"]);
	// Only a failed send can be answered by a resend.
	linkResend(sql, "resend", "again");
	assert.equal(readOperation(sql, MAILBOX, "resend")!.resentAs, null);
});

test("a campaign is one operation counting its copies, with when it will be done", () => {
	const { db, sql } = mailbox();
	const job = { id: "job_1", status: "running" as const, total: 3, failed: 0, subject: "Spring offer", actorUserId: "user-1", createdAt: NOW, updatedAt: NOW, errors: [] };
	syncCampaign(sql, job, (remaining) => new Date(NOW + remaining * 1_000).toISOString());
	let campaign = readOperation(sql, MAILBOX, "job_1")!;
	assert.deepEqual([campaign.kind, campaign.state, campaign.progress], ["campaign", "running", { done: 0, failed: 0, total: 3 }]);
	assert.equal(campaign.deadlineAt, new Date(NOW + 3_000).toISOString());
	for (const index of [0, 1, 2]) deliver(db, `copy-${index}`, "queued", { kind: "bulk", key: `bulk:job_1:${index}` });
	deliver(db, "other-campaign", "failed", { kind: "bulk", key: "bulk:job_10:0" });
	move(db, "copy-0", "sending");
	move(db, "copy-0", "sent");
	campaign = readOperation(sql, MAILBOX, "job_1")!;
	assert.deepEqual([campaign.state, campaign.progress], ["running", { done: 1, failed: 0, total: 3 }]);
	move(db, "copy-1", "sending");
	db.prepare("UPDATE outbound_deliveries SET dispatch_phase = 'preflight' WHERE id = 'copy-1'").run();
	assert.equal(readOperation(sql, MAILBOX, "job_1")!.progress?.done, 1, "a copy still being checked is not sent");
	// Handed to the provider it is sent: Stop cannot take it back, and the provider's answer leaves the count where it is.
	db.prepare("UPDATE outbound_deliveries SET dispatch_phase = 'provider' WHERE id = 'copy-1'").run();
	assert.equal(readOperation(sql, MAILBOX, "job_1")!.progress?.done, 2);
	move(db, "copy-1", "sent");
	assert.equal(readOperation(sql, MAILBOX, "job_1")!.progress?.done, 2);
	move(db, "copy-2", "sending");
	move(db, "copy-2", "failed");
	campaign = readOperation(sql, MAILBOX, "job_1")!;
	assert.deepEqual([campaign.state, campaign.progress], ["done", { done: 2, failed: 1, total: 3 }]);
	assert.equal(inFlight(campaign), false);
	// Copies are not sends of their own: the campaign is the one row.
	assert.equal(db.prepare("SELECT COUNT(*) AS n FROM operations").get()!.n, 1);
	// Its copies are found through the unique key's index, never by reading every delivery the mailbox ever sent.
	const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT 1 FROM outbound_deliveries WHERE ${campaignCopiesSql("?")}`).all("job_1").map((row) => String(row.detail));
	assert.match(plan.join(" "), /SEARCH outbound_deliveries USING INDEX .*idempotency_key[><=]/);
});

test("a stopped campaign queues no further copy, cancels the waiting ones, and ends cancelled: sent to n of m", { timeout: 120_000 }, async () => {
	const accepted = new Set<string>();
	const runtime = await startBulkRuntime({
		rate: 5,
		ses: (_call, body) => {
			accepted.add(body.EmailTags?.find((tag) => tag.Name === "DeliveryId")?.Value ?? "missing");
			return null;
		},
	});
	try {
		const { rpc } = runtime;
		const count = (query: string) => rpc<number>("/count", { query });
		const jobId = await runtime.startCampaign(Array.from({ length: 40 }, (_, index) => ({ email: `person-${index}@partner.example` })));
		const operation = () => rpc<Operation>("/operation", { id: jobId });
		for (let waited = 0; accepted.size < 3 && waited < 20_000; waited += 100) await new Promise((resolve) => setTimeout(resolve, 100));
		assert.ok(accepted.size >= 3, "copies were going out before the stop");
		const stopped = await rpc<Operation | null>("/stop", { jobId, actorUserId: runtime.actorUserId });
		assert.equal(stopped?.state, "cancelled");
		// Copies already on their way land; after that nothing more goes, however long the campaign had left.
		await new Promise((resolve) => setTimeout(resolve, 2_000));
		const sentAtStop = accepted.size;
		await new Promise((resolve) => setTimeout(resolve, 3_000));
		assert.equal(accepted.size, sentAtStop, "no copy goes after the stop");
		assert.ok(sentAtStop < 40, `the stop came before the end (${sentAtStop} of 40)`);
		const ended = await operation();
		assert.deepEqual([ended.state, ended.progress?.done, ended.progress?.total], ["cancelled", sentAtStop, 40]);
		assert.equal(campaignLine(ended), `Sent to ${sentAtStop} of 40, stopped`);
		assert.equal(await count("SELECT COUNT(*) AS n FROM outbound_deliveries WHERE status IN ('queued', 'retrying', 'sending')"), 0, "nothing waits to go");
		assert.equal(await count("SELECT COUNT(*) AS n FROM outbound_deliveries WHERE status = 'sent'"), sentAtStop);
		assert.equal(await count("SELECT COUNT(*) AS n FROM emails WHERE folder_id IN ('draft', 'outbox')"), 0, "a stopped copy leaves no draft and nothing in the outbox");
		// Stopping again finds nothing to stop; the operation stays as it ended.
		assert.equal(await rpc<Operation | null>("/stop", { jobId, actorUserId: runtime.actorUserId }), null);
		assert.equal((await operation()).state, "cancelled");
	} finally {
		await runtime.dispose();
	}
});

test("Stop landing while a copy is mid-dispatch stops that copy before the provider; the count and the end are exact", { timeout: 120_000 }, async () => {
	const accepted = new Set<string>();
	const runtime = await startBulkRuntime({
		rate: 5,
		ses: (_call, body) => {
			accepted.add(body.EmailTags?.find((tag) => tag.Name === "DeliveryId")?.Value ?? "missing");
			return null;
		},
	});
	try {
		const { rpc } = runtime;
		const count = (query: string) => rpc<number>("/count", { query });
		const jobId = await runtime.startCampaign(Array.from({ length: 40 }, (_, index) => ({ email: `person-${index}@partner.example` })));
		for (let waited = 0; accepted.size < 2 && waited < 20_000; waited += 50) await new Promise((resolve) => setTimeout(resolve, 50));
		// The next copy to be prepared waits at its last check before the provider; Stop lands right then.
		await rpc("/hold", {});
		for (let waited = 0; !(await rpc<boolean>("/held", {})) && waited < 20_000; waited += 50) await new Promise((resolve) => setTimeout(resolve, 50));
		const held = await rpc<string | null>("/value", { query: "SELECT id AS v FROM outbound_deliveries WHERE status = 'sending' AND dispatch_phase = 'preflight'" });
		assert.ok(held, "a copy is mid-dispatch");
		const stopped = await rpc<Operation | null>("/stop", { jobId, actorUserId: runtime.actorUserId });
		assert.equal(stopped?.state, "cancelled");
		await rpc("/release", {});
		await new Promise((resolve) => setTimeout(resolve, 2_000));
		assert.equal(accepted.has(held), false, "the copy being prepared when Stop landed never reached the provider");
		assert.equal(await rpc<string | null>("/value", { query: `SELECT status AS v FROM outbound_deliveries WHERE id = '${held}'` }), "cancelled");
		const sent = accepted.size;
		await new Promise((resolve) => setTimeout(resolve, 1_500));
		assert.equal(accepted.size, sent, "no copy goes after the stop");
		const ended = await rpc<Operation>("/operation", { id: jobId });
		assert.deepEqual([ended.state, ended.progress?.done, ended.progress?.total], ["cancelled", sent, 40]);
		assert.equal(campaignLine(ended), `Sent to ${sent} of 40, stopped`);
		assert.equal(await count("SELECT COUNT(*) AS n FROM outbound_deliveries WHERE status = 'sent'"), sent, "what the line says went is what went");
		assert.equal(await count("SELECT COUNT(*) AS n FROM outbound_deliveries WHERE status IN ('queued', 'retrying', 'sending')"), 0, "nothing waits to go");
		assert.equal(await count("SELECT COUNT(*) AS n FROM emails WHERE folder_id IN ('draft', 'outbox')"), 0, "a stopped copy leaves no draft and nothing in the outbox");
	} finally {
		await runtime.dispose();
	}
});

test("Stop landing while a copy is with the provider counts it as sent, and the stopped count never moves", { timeout: 120_000 }, async () => {
	const accepted = new Set<string>();
	let held: string | null = null;
	let answer!: () => void;
	const answered = new Promise<void>((resolve) => { answer = resolve; });
	const runtime = await startBulkRuntime({
		rate: 5,
		ses: async (_call, body) => {
			const id = body.EmailTags?.find((tag) => tag.Name === "DeliveryId")?.Value ?? "missing";
			// The third copy's provider call is in flight when Stop lands: it has gone, only its answer is late.
			if (accepted.size === 2 && held === null) {
				held = id;
				await answered;
			}
			accepted.add(id);
			return null;
		},
	});
	try {
		const { rpc } = runtime;
		const jobId = await runtime.startCampaign(Array.from({ length: 40 }, (_, index) => ({ email: `person-${index}@partner.example` })));
		for (let waited = 0; held === null && waited < 20_000; waited += 50) await new Promise((resolve) => setTimeout(resolve, 50));
		assert.ok(held, "a copy is with the provider");
		const stopped = await rpc<Operation | null>("/stop", { jobId, actorUserId: runtime.actorUserId });
		assert.deepEqual([stopped?.state, stopped?.progress?.done], ["cancelled", 3], "the copy with the provider is counted sent the moment Stop lands");
		answer();
		await new Promise((resolve) => setTimeout(resolve, 2_000));
		const ended = await rpc<Operation>("/operation", { id: jobId });
		assert.deepEqual([ended.state, ended.progress?.done], ["cancelled", 3], "its late answer moves nothing");
		assert.equal(campaignLine(ended), "Sent to 3 of 40, stopped");
		assert.equal(accepted.size, 3, "no copy goes after the stop");
		assert.equal(await rpc<number>("/count", { query: "SELECT COUNT(*) AS n FROM outbound_deliveries WHERE status = 'sent'" }), 3);
	} finally {
		await runtime.dispose();
	}
});

const source = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
function files(dir: string): string[] {
	return readdirSync(new URL(`../../${dir}`, import.meta.url)).flatMap((name) => {
		const path = `${dir}/${name}`;
		if (statSync(new URL(`../../${path}`, import.meta.url)).isDirectory()) return files(path);
		return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
	});
}

test("AI drafts and Briefs are written as operations by the worker that runs them", () => {
	const routes = source("workers/lib/ai/routes.ts");
	assert.match(routes, /runAiOperation\([^\n]+"draft"/);
	assert.match(routes, /runAiOperation\([^\n]+"brief"/);
	const { sql } = mailbox();
	for (const state of ["queued", "running", "done"] as const) {
		recordOperation(sql, { id: "draft_1", kind: "draft", subject: { kind: "conversation", id: "c-1" }, state, actor: { kind: "user", id: "user-1" } });
	}
	assert.equal(readOperation(sql, MAILBOX, "draft_1")!.state, "done");
});

test("a draft or rewrite in a composer that answers no conversation is an operation about that composer's draft", async () => {
	const { runAiOperation } = await import("../lib/ai/operation.ts");
	const { UnsupportedDraft } = await import("../lib/ai/drafts.ts");
	const { sql } = mailbox();
	const stub = { recordWork: async (input: Parameters<typeof recordOperation>[1]) => { recordOperation(sql, input); return null; } };
	const subject = { kind: "draft" as const, id: "5cbda523-8196-45d8-a378-46bea1170b9e" };
	assert.equal(await runAiOperation(stub as never, { kind: "user", id: "user-1" }, "draft", subject, undefined, async (writing) => {
		writing();
		return "words";
	}), "words");
	await assert.rejects(runAiOperation(stub as never, { kind: "user", id: "user-1" }, "draft", subject, undefined, async () => {
		throw new UnsupportedDraft();
	}), UnsupportedDraft);
	const rows = liveOperations(sql, MAILBOX).filter((operation) => operation.subject.kind === "draft");
	assert.deepEqual(rows.map(({ subject, state, error }) => [subject.id, state, error?.code ?? null]).sort(),
		[[subject.id, "done", null], [subject.id, "failed", "unsupported"]]);
	assert.throws(() => recordOperation(sql, { id: "x", kind: "draft", subject: { kind: "nothing" as never, id: "x" }, state: "queued", actor: { kind: "user" } }));
	// The route gives every draft request a subject: its conversation, or its composer's draft. None is refused.
	const routes = source("workers/lib/ai/routes.ts");
	assert.match(routes, /request\.composeId \? \{ kind: "draft", id: request\.composeId \} : null;\n\tif \(!subject\) throw new AiRequestError\(400/);
	assert.match(source("app/components/compose/ComposeAi.tsx"), /"conversationId" in input \? input : \{ \.\.\.input, composeId \}/);
});

test("no screen tells a long operation's progress itself: toasts are views of operation rows", () => {
	const views = new Set(["app/components/OperationToasts.tsx", "app/lib/operation-copy.ts"]);
	const progress = /(?:toast\w*\.add|notice\.\w+)\(\s*(?:\{\s*title:\s*)?["'`](?:Sending|Sent\b|Send canceled|Scheduled for|Done around|Sending again)/;
	const offenders = files("app").filter((path) => !views.has(path) && progress.test(source(path)));
	assert.deepEqual(offenders, []);
	// Whatever queues a send hands the operation it got back to the one store, so the toast exists before the composer closes.
	for (const path of files("app").filter((file) => /planComposeEnqueueResult\(/.test(source(file)) && !file.endsWith("outbound-enqueue-outcome.ts"))) {
		assert.match(source(path), /learnOperations\(/, path);
	}
	for (const path of ["workers/routes/send-email.ts", "workers/routes/reply-forward.ts", "workers/routes/outbound-deliveries.ts"]) {
		assert.match(source(path), /operation/, path);
	}
	// Toasts are the person's own operations: whoever seeds the signed-in actor gives the id operations carry.
	assert.match(source("app/root.tsx"), /actor: session \? \{ id: session\.sub,/);
	assert.match(source("workers/index.ts"), /id: session\.sub,/);
	// The pollers and client-side status copies this contract replaced stay gone.
	for (const path of files("app")) {
		assert.doesNotMatch(source(path), /refetchInterval[^\n]*(?:outbound|bulk|campaign)|pendingSends|trackSend|trackCampaign|BulkProgress|timed_out/i, path);
	}
});
