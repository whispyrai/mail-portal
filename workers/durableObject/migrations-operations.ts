import { OPERATION_KINDS, OPERATION_STATES, OPERATION_TRANSITIONS } from "../../shared/operation.ts";
import { NON_RETRYABLE_LOCAL_FAILURE_CODES } from "../lib/outbound-delivery-contract.ts";
import type { Migration } from "./migrations.ts";

const list = (values: readonly string[]) => values.map((value) => `'${value}'`).join(", ");
const LEGAL_MOVES = list(Object.entries(OPERATION_TRANSITIONS).flatMap(([from, to]) => to.map((state) => `${from}>${state}`)));

/** A delivery's status, as the operation a person sees: waiting (Undo open, or a provider retry), going, landed, failed, cancelled. */
const SEND_STATE = `CASE NEW.status WHEN 'queued' THEN 'queued' WHEN 'retrying' THEN 'queued' WHEN 'sending' THEN 'running'
	WHEN 'sent' THEN 'done' WHEN 'cancelled' THEN 'cancelled' ELSE 'failed' END`;
/** Why it failed, as a code the app explains: a bounce carries what the recipient's side said ("bounced:mailbox_not_found"). */
const SEND_ERROR_CODE = `CASE NEW.status WHEN 'bounced' THEN 'bounced:' || COALESCE(NEW.last_error_message, '') WHEN 'unknown' THEN 'unclear'
	WHEN 'failed' THEN COALESCE(NEW.last_error_code, 'failed') END`;
/** Sending the same message again can help a failure, never a bounce (the address is wrong) or an unclear send (it may have left). */
const SEND_RETRYABLE = `CASE NEW.status WHEN 'failed' THEN COALESCE(NEW.last_error_code, '') NOT IN (${list(NON_RETRYABLE_LOCAL_FAILURE_CODES)})
	WHEN 'bounced' THEN 0 WHEN 'unknown' THEN 0 END`;
const SEND_DEADLINE = `CASE NEW.status WHEN 'queued' THEN NEW.available_at WHEN 'retrying' THEN COALESCE(NEW.next_attempt_at, NEW.available_at) END`;
/** Who a send is to, as its toast says it: the name of the person it answers when it goes back to them alone, else the recipients. */
const SEND_TITLE = (email: string) => `COALESCE(
	(SELECT NULLIF(trim(o.sender_name), '') FROM emails o WHERE o.message_id = ${email}.in_reply_to AND lower(trim(o.sender)) = lower(trim(${email}.recipient)) LIMIT 1),
	${email}.recipient, '')`;
const SEND_SCHEDULED = `(NEW.status = 'queued' AND NEW.scheduled_for IS NOT NULL AND NEW.scheduled_for > NEW.undo_until)`;

/** The campaign a copy belongs to: its outbox key is `bulk:<job id>:<recipient index>`. */
const CAMPAIGN_OF = `substr(NEW.idempotency_key, 6, instr(substr(NEW.idempotency_key, 6), ':') - 1)`;
/**
 * A campaign's copies counted from the outbox: sent, and ended without being sent. A copy is sent once it is handed to
 * the provider: Stop cannot take it back, and the provider's answer only confirms it, so a stopped count never moves.
 */
export const CAMPAIGN_COPY_COUNTS = `SELECT COALESCE(SUM(status = 'sent' OR (status = 'sending' AND dispatch_phase = 'provider')), 0),
	COALESCE(SUM(status IN ('failed', 'bounced', 'unknown', 'cancelled')), 0)`;
/** A campaign's copies, `bulk:<campaign>:<n>`, read as a range of the unique key's index (a GLOB built by || scans). */
export const campaignCopiesSql = (campaign: string) =>
	`kind = 'bulk' AND idempotency_key >= 'bulk:' || ${campaign} || ':' AND idempotency_key < 'bulk:' || ${campaign} || ';'`;
/** Its total and skipped copies come from the job. */
const CAMPAIGN_COUNTS = `UPDATE operations SET (progress_done, progress_failed) = (
		${CAMPAIGN_COPY_COUNTS}
		FROM outbound_deliveries WHERE ${campaignCopiesSql("operations.id")}
	), updated_at = NEW.updated_at
	WHERE id = ${CAMPAIGN_OF} AND kind = 'campaign';
	UPDATE operations SET state = CASE
		WHEN progress_done + progress_failed + skipped >= progress_total THEN 'done' ELSE 'running' END
	WHERE id = ${CAMPAIGN_OF} AND kind = 'campaign' AND state IN ('queued', 'running', 'done');`;

const CHANGE = (operation: "created" | "updated") => `INSERT INTO mailbox_changes(schema_version, committed_at, resource, entity_id, parent_id, operation)
	VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'operation', NEW.id, NULL, '${operation}');`;

/**
 * v16, one operation contract. Every long piece of work is one row: a send is
 * its delivery seen as the person sees it, a campaign counts its copies, an AI draft or Brief is written by the
 * worker that runs it. The rows move only along shared/operation.ts's transitions, the database refusing any other
 * move, and each change reaches the app through the live feed. Existing deliveries get their row; nothing else moves.
 */
export const operationMigrations: Migration[] = [{
	name: "60_operations",
	sql: `
		CREATE TABLE operations (
			id TEXT PRIMARY KEY,
			kind TEXT NOT NULL CHECK(kind IN (${list(OPERATION_KINDS)})),
			subject_kind TEXT NOT NULL CHECK(subject_kind IN ('conversation', 'campaign', 'draft')),
			subject_id TEXT NOT NULL,
			email_id TEXT,
			state TEXT NOT NULL CHECK(state IN (${list(OPERATION_STATES)})),
			title TEXT NOT NULL DEFAULT '',
			progress_done INTEGER,
			progress_failed INTEGER,
			progress_total INTEGER,
			skipped INTEGER NOT NULL DEFAULT 0,
			error_code TEXT,
			error_retryable INTEGER,
			deadline_at TEXT,
			scheduled INTEGER NOT NULL DEFAULT 0,
			resent_as TEXT,
			actor_kind TEXT NOT NULL,
			actor_id TEXT,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL,
			CHECK((state = 'failed') = (error_code IS NOT NULL))
		);
		CREATE INDEX idx_operations_live ON operations(state, updated_at);
		CREATE INDEX idx_operations_subject ON operations(kind, subject_id);
		CREATE INDEX idx_operations_email ON operations(email_id) WHERE email_id IS NOT NULL;
		CREATE INDEX idx_operations_resent_as ON operations(resent_as) WHERE resent_as IS NOT NULL;

		CREATE TRIGGER operations_legal_move BEFORE UPDATE OF state ON operations
		WHEN OLD.state <> NEW.state AND (OLD.state || '>' || NEW.state) NOT IN (${LEGAL_MOVES})
		BEGIN SELECT RAISE(ABORT, 'an operation moves only along its legal transitions'); END;
		CREATE TRIGGER operations_feed_insert AFTER INSERT ON operations BEGIN ${CHANGE("created")} END;
		CREATE TRIGGER operations_feed_update AFTER UPDATE ON operations BEGIN ${CHANGE("updated")} END;
		-- A resend that is undone answers nothing: the failure it was fixing stands again.
		CREATE TRIGGER operations_resend_undone AFTER UPDATE OF state ON operations WHEN NEW.state = 'cancelled'
		BEGIN UPDATE operations SET resent_as = NULL WHERE resent_as = NEW.id; END;

		CREATE TRIGGER operations_send_insert AFTER INSERT ON outbound_deliveries WHEN NEW.kind <> 'bulk'
		BEGIN
			INSERT OR IGNORE INTO operations (id, kind, subject_kind, subject_id, email_id, state, title, error_code, error_retryable,
				deadline_at, scheduled, actor_kind, actor_id, created_at, updated_at)
			SELECT NEW.id, 'send', 'conversation', COALESCE((SELECT COALESCE(thread_id, id) FROM emails WHERE id = NEW.email_id), NEW.email_id),
				NEW.email_id, ${SEND_STATE}, COALESCE((SELECT ${SEND_TITLE("e")} FROM emails e WHERE e.id = NEW.email_id), ''), ${SEND_ERROR_CODE}, ${SEND_RETRYABLE},
				${SEND_DEADLINE}, ${SEND_SCHEDULED}, NEW.actor_kind, NEW.actor_id, NEW.created_at, NEW.updated_at;
		END;
		CREATE TRIGGER operations_send_update AFTER UPDATE ON outbound_deliveries WHEN NEW.kind <> 'bulk' AND (
			OLD.status IS NOT NEW.status OR OLD.available_at IS NOT NEW.available_at OR OLD.next_attempt_at IS NOT NEW.next_attempt_at
			OR OLD.last_error_code IS NOT NEW.last_error_code)
		BEGIN
			UPDATE operations SET state = ${SEND_STATE}, error_code = ${SEND_ERROR_CODE}, error_retryable = ${SEND_RETRYABLE},
				deadline_at = ${SEND_DEADLINE}, scheduled = ${SEND_SCHEDULED}, updated_at = NEW.updated_at
			WHERE id = NEW.id;
		END;
		CREATE TRIGGER operations_campaign_insert AFTER INSERT ON outbound_deliveries WHEN NEW.kind = 'bulk'
		BEGIN ${CAMPAIGN_COUNTS} END;
		CREATE TRIGGER operations_campaign_update AFTER UPDATE OF status, dispatch_phase ON outbound_deliveries
		WHEN NEW.kind = 'bulk' AND (OLD.status IS NOT NEW.status OR OLD.dispatch_phase IS NOT NEW.dispatch_phase)
		BEGIN ${CAMPAIGN_COUNTS} END;

		INSERT INTO operations (id, kind, subject_kind, subject_id, email_id, state, title, error_code, error_retryable,
			deadline_at, scheduled, actor_kind, actor_id, created_at, updated_at)
		SELECT NEW.id, 'send', 'conversation', COALESCE(e.thread_id, e.id, NEW.email_id), NEW.email_id, ${SEND_STATE},
			${SEND_TITLE("e")}, ${SEND_ERROR_CODE}, ${SEND_RETRYABLE}, ${SEND_DEADLINE}, ${SEND_SCHEDULED},
			NEW.actor_kind, NEW.actor_id, NEW.created_at, NEW.updated_at
		FROM outbound_deliveries NEW LEFT JOIN emails e ON e.id = NEW.email_id WHERE NEW.kind <> 'bulk';
	`,
},
{
	name: "61_cited_ai",
	sql: `
		DROP TABLE IF EXISTS today_brief_generation_claims;
		UPDATE conversations SET brief_line = NULL, brief_line_email_id = NULL WHERE brief_line IS NOT NULL;
	`,
}];
