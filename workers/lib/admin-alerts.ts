import type { AdminAlert, AdminAlertKind } from "../../shared/admin-alerts.ts";
import type { Env } from "../types.ts";
import { getMailboxStub } from "./email-helpers.ts";
import { inboundReconciliationAnomalyKey } from "./inbound-reconciliation-anomaly.ts";

const TITLES: Record<AdminAlertKind, string> = {
	inbound_stuck: "Incoming mail is waiting for review",
	inbound_failed: "Incoming mail could not be stored",
	alarm_lane: "A mailbox timer keeps failing",
	ai_budget: "AI spend reached its alert threshold",
};

/** How many failures in a row make an alarm lane an alert. */
export const ALARM_LANE_ALERT_FAILURES = 3;

type Row = {
	id: string;
	kind: AdminAlertKind;
	alert_key: string;
	detail: string;
	occurrences: number;
	status: "open" | "resolved";
	first_seen_at: number;
	last_seen_at: number;
	resolved_at: number | null;
	resolved_by: string | null;
};

const fromRow = (row: Row): AdminAlert => ({
	id: row.id,
	kind: row.kind,
	title: TITLES[row.kind],
	key: row.alert_key,
	detail: row.detail,
	occurrences: row.occurrences,
	status: row.status,
	firstSeenAt: new Date(row.first_seen_at).toISOString(),
	lastSeenAt: new Date(row.last_seen_at).toISOString(),
	resolvedAt: row.resolved_at === null ? null : new Date(row.resolved_at).toISOString(),
	resolvedBy: row.resolved_by,
});

/** Open an alert, or note one more sighting of the open one. A new alert is pushed to every admin. */
export async function raiseAlert(env: Env, kind: AdminAlertKind, key: string, detail: string, now = Date.now()) {
	const seen = await env.DB.prepare(
		`UPDATE admin_alerts SET last_seen_at = ?1, detail = ?2, occurrences = occurrences + 1
		 WHERE kind = ?3 AND alert_key = ?4 AND status = 'open' RETURNING id`,
	)
		.bind(now, detail, kind, key)
		.first();
	if (seen) return;
	const id = crypto.randomUUID();
	const opened = await env.DB.prepare(
		`INSERT INTO admin_alerts (id, kind, alert_key, detail, status, first_seen_at, last_seen_at)
		 VALUES (?1, ?2, ?3, ?4, 'open', ?5, ?5) ON CONFLICT DO NOTHING RETURNING id`,
	)
		.bind(id, kind, key, detail, now)
		.first();
	if (!opened) return;
	const { results } = await env.DB.prepare(
		`SELECT u.id AS user_id, m.id AS mailbox_id FROM users u
		 JOIN mailboxes m ON m.owner_user_id = u.id AND m.type = 'PERSONAL' AND m.is_active = 1
		 WHERE u.role = 'ADMIN' AND u.is_active = 1`,
	).all<{ user_id: string; mailbox_id: string }>();
	await Promise.allSettled(
		results.map((admin) =>
			getMailboxStub(env, admin.mailbox_id).pushAlert(admin.user_id, admin.mailbox_id, { id, title: TITLES[kind], body: detail }),
		),
	);
}

export async function listAlerts(env: Env, status: "open" | "resolved", limit = 100): Promise<AdminAlert[]> {
	const { results } = await env.DB.prepare(
		"SELECT * FROM admin_alerts WHERE status = ? ORDER BY last_seen_at DESC LIMIT ?",
	)
		.bind(status, limit)
		.all<Row>();
	return results.map(fromRow);
}

export async function resolveAlert(env: Env, id: string, adminId: string, now = Date.now()) {
	return Boolean(
		await env.DB.prepare(
			`UPDATE admin_alerts SET status = 'resolved', resolved_at = ?2, resolved_by = ?3
			 WHERE id = ?1 AND status = 'open' RETURNING id`,
		)
			.bind(id, now, adminId)
			.first(),
	);
}

const ANOMALY_PREFIX = inboundReconciliationAnomalyKey("").replace(/\.json$/, "");

/** Read the states that mean someone must act and raise what is found: inbound pending review, AI spend at threshold. */
export async function sweepAdminAlerts(env: Env, now = new Date()) {
	const anomalies = await env.RAW_MAIL_BUCKET.list({ prefix: ANOMALY_PREFIX, limit: 1000, include: ["customMetadata"] });
	const pending = anomalies.objects.filter((object) => object.customMetadata?.status === "pending_operator_review");
	if (pending.length) {
		const oldest = pending.reduce((first, object) => (object.uploaded < first ? object.uploaded : first), pending[0]!.uploaded);
		await raiseAlert(
			env,
			"inbound_stuck",
			"pending_review",
			`${pending.length === 1 ? "1 incoming message needs" : `${pending.length} incoming messages need`} review, the oldest since ${oldest.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" })}.`,
			now.getTime(),
		);
	}
	const month = now.toISOString().slice(0, 7);
	const { results } = await env.DB.prepare(
		`SELECT environment, month_key, spent_micros, approved_budget_micros FROM ai_usage_months
		 WHERE alert_emitted_at IS NOT NULL AND month_key = ?`,
	)
		.bind(month)
		.all<{ environment: string; month_key: string; spent_micros: number; approved_budget_micros: number }>();
	for (const row of results) {
		await raiseAlert(
			env,
			"ai_budget",
			`${row.environment}:${row.month_key}`,
			`AI spend for ${row.month_key} is $${(row.spent_micros / 1e6).toFixed(2)} of the $${(row.approved_budget_micros / 1e6).toFixed(2)} budget.`,
			now.getTime(),
		);
	}
}
