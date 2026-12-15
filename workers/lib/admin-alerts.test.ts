import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { Env } from "../types.ts";
import { listAlerts, raiseAlert, resolveAlert, sweepAdminAlerts } from "./admin-alerts.ts";

function d1(db: DatabaseSync) {
	return {
		prepare(sql: string) {
			let values: unknown[] = [];
			const statement = {
				bind(...next: unknown[]) {
					values = next;
					return statement;
				},
				async first() {
					return db.prepare(sql).get(...(values as never[])) ?? null;
				},
				async all() {
					return { results: db.prepare(sql).all(...(values as never[])) };
				},
			};
			return statement;
		},
	};
}

function setup(anomalies: { status: string; uploaded: Date }[] = []) {
	const db = new DatabaseSync(":memory:");
	for (const file of ["0001_create_users", "0003_create_mailbox_access", "0004_create_ai_cost_controls", "0015_create_admin_alerts"]) {
		db.exec(readFileSync(new URL(`../../migrations/${file}.sql`, import.meta.url), "utf8"));
	}
	const pushes: string[] = [];
	const env = {
		DB: d1(db),
		RAW_MAIL_BUCKET: { list: async () => ({ objects: anomalies.map((anomaly) => ({ customMetadata: { status: anomaly.status }, uploaded: anomaly.uploaded })) }) },
		MAILBOX: {
			idFromName: (name: string) => name,
			get: (name: string) => ({ pushAlert: async (userId: string) => pushes.push(`${name}:${userId}`) }),
		},
	} as unknown as Env;
	return { db, env, pushes };
}

test("an alert opens once, counts repeats, pushes admins once, and resolves", async () => {
	const { db, env, pushes } = setup();
	db.exec(`INSERT INTO users (id, email, password_hash, password_salt, mailbox_address, role, is_active, created_at, updated_at) VALUES ('admin', 'admin@x.example', 'h', 's', 'admin@x.example', 'ADMIN', 1, 1, 1);
		INSERT INTO mailboxes (id, address, type, owner_user_id, is_active, created_at, updated_at) VALUES ('admin@x.example', 'admin@x.example', 'PERSONAL', 'admin', 1, 1, 1);`);
	await raiseAlert(env, "inbound_failed", "q", "first", 1);
	await raiseAlert(env, "inbound_failed", "q", "second", 2);
	const [alert] = await listAlerts(env, "open");
	assert.equal(alert?.occurrences, 2);
	assert.equal(alert?.detail, "second");
	assert.deepEqual(pushes, ["admin@x.example:admin"]);
	assert.equal(await resolveAlert(env, alert!.id, "admin"), true);
	assert.equal((await listAlerts(env, "open")).length, 0);
	await raiseAlert(env, "inbound_failed", "q", "again", 3);
	assert.equal((await listAlerts(env, "open")).length, 1);
});

test("the sweep raises mail pending review and AI spend at its threshold", async () => {
	const { db, env } = setup([
		{ status: "pending_operator_review", uploaded: new Date("2026-12-01T00:00:00Z") },
		{ status: "resolved", uploaded: new Date("2026-11-01T00:00:00Z") },
	]);
	db.prepare("INSERT INTO ai_usage_months (environment, month_key, spent_micros, approved_budget_micros, alert_emitted_at, updated_at) VALUES ('production', '2026-12', 25000000, 50000000, 1, 1)").run();
	await sweepAdminAlerts(env, new Date("2026-12-08T00:00:00Z"));
	const alerts = await listAlerts(env, "open");
	assert.deepEqual(alerts.map((alert) => alert.kind).sort(), ["ai_budget", "inbound_stuck"]);
	assert.match(alerts.find((alert) => alert.kind === "inbound_stuck")!.detail, /^1 incoming message/);
});
