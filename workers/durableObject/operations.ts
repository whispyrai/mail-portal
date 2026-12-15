import { CAMPAIGN_COPY_COUNTS, campaignCopiesSql } from "./migrations-operations.ts";
import { RECENT_OPERATION_MS, type Operation, type OperationKind, type OperationState } from "../../shared/operation.ts";

type Row = {
	id: string; kind: OperationKind; subject_kind: Operation["subject"]["kind"]; subject_id: string; email_id: string | null;
	state: OperationState; title: string; progress_done: number | null; progress_failed: number | null; progress_total: number | null;
	skipped: number; error_code: string | null; error_retryable: number | null; deadline_at: string | null; scheduled: number;
	resent_as: string | null; actor_kind: string; actor_id: string | null; created_at: string; updated_at: string;
};

export function fromOperationRow(mailboxId: string, row: Row): Operation {
	return {
		id: row.id,
		mailboxId,
		kind: row.kind,
		subject: { kind: row.subject_kind, id: row.subject_id },
		emailId: row.email_id,
		state: row.state,
		title: row.title,
		progress: row.progress_total === null ? null : {
			done: row.progress_done ?? 0,
			total: row.progress_total,
			failed: (row.progress_failed ?? 0) + row.skipped,
		},
		error: row.error_code === null ? null : { code: row.error_code, retryable: row.error_retryable === 1 },
		deadlineAt: row.deadline_at,
		scheduled: row.scheduled === 1,
		resentAs: row.resent_as,
		actor: { kind: row.actor_kind, id: row.actor_id },
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	};
}

/**
 * What the app holds: everything still moving or failed, anything that ended in the last day (so its toast or row can
 * say how), and the resend each failure points at.
 */
export function liveOperations(sql: SqlStorage, mailboxId: string, now = Date.now()): Operation[] {
	const since = new Date(now - RECENT_OPERATION_MS).toISOString();
	return sql.exec<Row>(
		`SELECT * FROM operations WHERE state IN ('queued', 'running', 'failed') OR updated_at >= ?
			OR id IN (SELECT resent_as FROM operations WHERE state = 'failed' AND resent_as IS NOT NULL)
		 ORDER BY created_at DESC LIMIT 500`,
		since,
	).toArray().map((row) => fromOperationRow(mailboxId, row));
}

/** A draft or Brief whose worker died before it said how it ended has failed; left running it would hold its button for good. */
export function settleAbandonedWork(sql: SqlStorage, now = Date.now()) {
	sql.exec(`UPDATE operations SET state = 'failed', error_code = 'unavailable', error_retryable = 1, updated_at = ?1
		WHERE state IN ('queued', 'running') AND updated_at < ?2 AND kind IN ('draft', 'brief')`,
	new Date(now).toISOString(), new Date(now - 2 * 60_000).toISOString());
}

export function operationsById(sql: SqlStorage, mailboxId: string, ids: readonly string[]): Operation[] {
	const unique = [...new Set(ids)];
	return unique.length === 0 ? [] : sql.exec<Row>(
		`SELECT * FROM operations WHERE id IN (SELECT value FROM json_each(?))`, JSON.stringify(unique),
	).toArray().map((row) => fromOperationRow(mailboxId, row));
}

export function readOperation(sql: SqlStorage, mailboxId: string, id: string): Operation | null {
	return operationsById(sql, mailboxId, [id])[0] ?? null;
}

/** A failed send fixed and sent again: the failure now reads as that resend's outcome. */
export function linkResend(sql: SqlStorage, failedId: string, resendId: string) {
	sql.exec(`UPDATE operations SET resent_as = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
		WHERE id = ? AND kind = 'send' AND state = 'failed'`, resendId, failedId);
}

/**
 * Start or move one operation the worker runs itself (an AI draft, a Brief) or a campaign's job-level facts. The
 * database refuses a move its transitions do not allow; an error is written only with a failure.
 */
export function recordOperation(sql: SqlStorage, input: {
	id: string; kind: OperationKind; subject: Operation["subject"]; state: OperationState; title?: string;
	actor: { kind: string; id?: string | null }; deadlineAt?: string | null; error?: Operation["error"];
	total?: number; skipped?: number; at?: string;
}) {
	const at = input.at ?? new Date().toISOString();
	const error = input.state === "failed" ? input.error ?? { code: "failed", retryable: true } : null;
	sql.exec(
		`INSERT INTO operations (id, kind, subject_kind, subject_id, state, title, progress_done, progress_failed, progress_total, skipped,
			error_code, error_retryable, deadline_at, actor_kind, actor_id, created_at, updated_at)
		 VALUES (?1, ?2, ?3, ?4, ?5, ?6, CASE WHEN ?7 IS NULL THEN NULL ELSE 0 END, CASE WHEN ?7 IS NULL THEN NULL ELSE 0 END, ?7, ?8,
			?9, ?10, ?11, ?12, ?13, ?14, ?14)
		 ON CONFLICT(id) DO UPDATE SET state = excluded.state, error_code = excluded.error_code, error_retryable = excluded.error_retryable,
			deadline_at = excluded.deadline_at, progress_total = COALESCE(excluded.progress_total, progress_total),
			skipped = excluded.skipped, title = CASE WHEN excluded.title = '' THEN title ELSE excluded.title END, updated_at = excluded.updated_at`,
		input.id, input.kind, input.subject.kind, input.subject.id, input.state, input.title ?? "", input.total ?? null, input.skipped ?? 0,
		error?.code ?? null, error ? Number(error.retryable) : null, input.deadlineAt ?? null, input.actor.kind, input.actor.id ?? null, at,
	);
}

/**
 * A campaign's operation, kept from its job: total, copies that never reached the outbox, and how the job ended. The
 * outbox triggers count the copies themselves as they land or fail.
 */
export function syncCampaign(sql: SqlStorage, job: {
	id: string; status: "preparing" | "queued" | "running" | "done" | "failed" | "cancelled"; total: number; failed: number;
	subject: string; displaySubject?: string; actorUserId: string; createdAt: number; updatedAt: number;
	errors: { error: string }[];
}, eta?: (remaining: number) => string) {
	const at = new Date(job.updatedAt || Date.now()).toISOString();
	sql.exec(
		`INSERT OR IGNORE INTO operations (id, kind, subject_kind, subject_id, state, title, progress_done, progress_failed, progress_total,
			actor_kind, actor_id, created_at, updated_at)
		 VALUES (?1, 'campaign', 'campaign', ?1, 'queued', ?2, 0, 0, ?3, 'user', ?4, ?5, ?6)`,
		job.id, job.displaySubject ?? job.subject, job.total, job.actorUserId || null, new Date(job.createdAt || Date.now()).toISOString(), at,
	);
	sql.exec(
		`UPDATE operations SET progress_total = ?2, skipped = ?3, updated_at = ?4, (progress_done, progress_failed) = (
			${CAMPAIGN_COPY_COUNTS}
			FROM outbound_deliveries WHERE ${campaignCopiesSql("?1")})
		 WHERE id = ?1 AND kind = 'campaign'`,
		job.id, job.total, job.failed, at,
	);
	const failed = job.status === "failed";
	sql.exec(
		`UPDATE operations SET state = CASE
				WHEN state IN ('cancelled', 'failed') THEN state
				WHEN ?2 = 'cancelled' THEN 'cancelled'
				WHEN ?2 = 'failed' THEN 'failed'
				WHEN progress_done + progress_failed + skipped >= progress_total THEN 'done'
				WHEN ?2 IN ('preparing', 'queued') AND progress_done + progress_failed = 0 THEN state
				ELSE 'running' END,
			error_code = CASE WHEN ?3 THEN ?4 ELSE error_code END, error_retryable = CASE WHEN ?3 THEN 0 ELSE error_retryable END
		 WHERE id = ?1 AND kind = 'campaign'`,
		job.id, job.status, failed ? 1 : 0, failed ? (job.errors.at(-1)?.error ?? "preparation_failed").slice(0, 200) : null,
	);
	if (!eta) return;
	// While copies are still to go, the operation carries when the last one will have: "Done around 3:40 PM".
	const { live, remaining } = sql.exec<{ live: number; remaining: number }>(
		`SELECT state IN ('queued', 'running') AS live, progress_total - progress_done - progress_failed - skipped AS remaining
		 FROM operations WHERE id = ? AND kind = 'campaign'`, job.id,
	).one();
	sql.exec("UPDATE operations SET deadline_at = ? WHERE id = ? AND kind = 'campaign'", live && remaining > 0 ? eta(remaining) : null, job.id);
}
