import { historicalAutomaticMailSql } from "../lib/ai/follow-up.ts";
import { apply } from "./commands.ts";
import type { Migration } from "./migrations.ts";
import type { ConversationState, Place } from "../../shared/conversation-state.ts";

/** A message's folder is its kind from here on; where its conversation is lives in conversation_state. */
export const MESSAGE_KINDS = ["inbox", "sent", "draft", "outbox", "_cancelled_outbound"] as const;
const KINDS = MESSAGE_KINDS.map((kind) => `'${kind}'`).join(", ");
/** A draft someone moved to Trash was thrown away: it is retired, never a live draft again. */
const trashedDraft = (alias: string) => `(${alias}folder_id = 'trash' AND ${alias}previous_folder_id IS 'draft')`;

/** A state row is written only together with the event that explains it: the newest event of that conversation, with the same after. */
const MATCHES_EVENT = `EXISTS (
	SELECT 1 FROM conversation_events e
	WHERE e.seq = NEW.seq AND e.conversation_id = NEW.conversation_id
		AND NOT EXISTS (SELECT 1 FROM conversation_events n WHERE n.conversation_id = NEW.conversation_id AND n.seq > NEW.seq)
		AND json_extract(e.after, '$.place') = NEW.place AND json_extract(e.after, '$.owed') = NEW.owed
		AND json_extract(e.after, '$.read') = NEW.read AND json_extract(e.after, '$.laterUntil') IS NEW.later_until
)`;

/** Queue the conversation `id` names (an expression or a one-row SELECT) for settling, once. */
const QUEUE = (id: string) => `INSERT INTO conversation_settle_queue SELECT id FROM (SELECT (${id}) AS id)
	WHERE id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM conversation_settle_queue q WHERE q.conversation_id = id);`;
const BOUNCED = "SELECT COALESCE(e.thread_id, e.id) FROM outbound_deliveries d JOIN emails e ON e.id = d.email_id WHERE d.id = NEW.delivery_id";

const CHANGE_SQL = (resource: string, entity: string, parent: string) => `INSERT INTO mailbox_changes(schema_version, committed_at, resource, entity_id, parent_id, operation)
	VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), '${resource}', ${entity}, ${parent}, 'updated');`;

/** Old activity that was a change to a conversation (or a look at one) moves into the conversation's history. */
const HISTORY_ACTIONS = [
	"conversation_done", "conversation_to_inbox", "conversation_archived", "conversation_trashed", "conversation_read_state_changed",
	"conversation_snoozed", "conversation_unsnoozed", "conversation_woken_by_reply", "thread_marked_read", "batch_archive", "batch_trash",
	"batch_mark_read", "batch_mark_unread", "email_moved", "email_trashed", "email_restored", "email_updated", "email_snoozed",
	"email_unsnoozed", "snooze_due_wake_batch", "sender_decided", "teammate_replied", "conversation_opened", "draft_created",
];

type Built = { id: string; inbox: number; junk: number; done: number; trash: number; snoozed: number; snoozed_until: string | null; dismissed: number };
type LaterRow = { conversation_id: string; until: string; only_if_no_reply: number; state: "waiting" | "due"; set_by: string | null; set_at: string };

/**
 * Where a conversation is, read from where its messages were: Later first (one that came due is in the Inbox), then
 * anything still in the Inbox, then Junk, Done, Trash. A Later time already past comes back on the mailbox's next alarm.
 */
function placeFrom(row: Built, later: LaterRow | undefined): Pick<ConversationState, "place" | "laterUntil"> {
	if (later?.state === "waiting") return { place: "later", laterUntil: later.until };
	if (later?.state === "due") return { place: "inbox", laterUntil: null };
	if (row.snoozed && !later && row.snoozed_until) return { place: "later", laterUntil: row.snoozed_until };
	const place: Place = row.inbox || row.snoozed ? "inbox" : row.junk ? "junk" : row.done || row.dismissed ? "done" : row.trash ? "trash" : "inbox";
	return { place, laterUntil: null };
}

/** Drop the triggers that write `table`'s rows into the feed or the search index, run `change`, and put them back as they were. */
function withoutTriggers(sql: SqlStorage, names: string[], change: () => void) {
	const saved = names.flatMap((name) => sql.exec<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?", name).toArray());
	for (const name of names) sql.exec(`DROP TRIGGER IF EXISTS ${name}`);
	change();
	for (const trigger of saved) sql.exec(trigger.sql);
}

/**
 * v16, the conversation is the unit. One state row per conversation and an
 * append-only event log; nothing is lost:
 * - Later comes from both of its old stores (the later table and mail moved to Later); one that already came due is in the Inbox.
 * - Done, Junk and Trash come from where the conversation's mail was; mail still in the Inbox keeps the conversation there.
 *   A conversation taken off Waiting on Them is Done.
 * - Owed is decided by the same rule the mailbox uses from now on (shared/conversation-state.ts decideOwed).
 * - Each message keeps its kind (received, sent, draft, sending, retired); the old Later, Done, Junk and Trash folders and the
 *   columns that tracked moves between them go.
 * - Conversation activity (Done, Later, read, opened, drafts, teammate replies, sends by a person) moves into the event log,
 *   which Team Health, teammate activity and the live feed read.
 * - The feed gains one conversation resource; the dead label resources go.
 */
export const conversationStateMigrations: Migration[] = [{
	name: "57_conversation_state",
	sql: `
		CREATE TABLE conversation_events (
			seq INTEGER PRIMARY KEY AUTOINCREMENT,
			conversation_id TEXT,
			batch TEXT NOT NULL,
			kind TEXT NOT NULL,
			actor_kind TEXT NOT NULL,
			actor_id TEXT,
			email_id TEXT,
			command TEXT NOT NULL,
			before TEXT,
			after TEXT,
			inverse TEXT,
			undoes INTEGER,
			at TEXT NOT NULL
		);
		CREATE INDEX idx_conversation_events_conversation ON conversation_events(conversation_id, seq);
		CREATE INDEX idx_conversation_events_batch ON conversation_events(batch);
		CREATE INDEX idx_conversation_events_kind ON conversation_events(kind, at);
		CREATE INDEX idx_conversation_events_email ON conversation_events(email_id) WHERE email_id IS NOT NULL;
		CREATE INDEX idx_conversation_events_actor ON conversation_events(actor_id, at) WHERE actor_id IS NOT NULL;
		CREATE TRIGGER conversation_events_append_only_update BEFORE UPDATE ON conversation_events
		BEGIN SELECT RAISE(ABORT, 'conversation_events is append-only'); END;
		CREATE TRIGGER conversation_events_append_only_delete BEFORE DELETE ON conversation_events
		BEGIN SELECT RAISE(ABORT, 'conversation_events is append-only'); END;

		CREATE TABLE conversation_state (
			conversation_id TEXT PRIMARY KEY,
			place TEXT NOT NULL CHECK(place IN ('inbox', 'later', 'done', 'junk', 'trash')),
			owed TEXT NOT NULL CHECK(owed IN ('us', 'them', 'nobody')),
			read INTEGER NOT NULL CHECK(read IN (0, 1)),
			later_until TEXT,
			seq INTEGER NOT NULL,
			CHECK((place = 'later') = (later_until IS NOT NULL))
		) WITHOUT ROWID;
		CREATE INDEX idx_conversation_state_place ON conversation_state(place, owed);
		CREATE INDEX idx_conversation_state_later ON conversation_state(later_until) WHERE place = 'later';
		CREATE TRIGGER conversation_state_insert_by_event BEFORE INSERT ON conversation_state WHEN NOT ${MATCHES_EVENT}
		BEGIN SELECT RAISE(ABORT, 'conversation_state changes only through apply()'); END;
		CREATE TRIGGER conversation_state_update_by_event BEFORE UPDATE ON conversation_state WHEN NOT ${MATCHES_EVENT}
		BEGIN SELECT RAISE(ABORT, 'conversation_state changes only through apply()'); END;
		CREATE TRIGGER conversation_state_kept BEFORE DELETE ON conversation_state
		BEGIN SELECT RAISE(ABORT, 'a conversation keeps its state row'); END;
		-- Mail in Junk or Trash is never AI search evidence: its conversation going there drops what the index held.
		CREATE TRIGGER semantic_sources_leave_with_conversation AFTER UPDATE OF place ON conversation_state
		WHEN NEW.place IN ('junk', 'trash') AND OLD.place NOT IN ('junk', 'trash')
		BEGIN
			DELETE FROM semantic_sources WHERE message_id IN (SELECT id FROM emails WHERE COALESCE(thread_id, id) = NEW.conversation_id);
			DELETE FROM semantic_attachment_extractions WHERE message_id IN (SELECT id FROM emails WHERE COALESCE(thread_id, id) = NEW.conversation_id);
		END;

		-- A fact owed is decided from changed outside apply(): a send's status or bounce, a message's kind, triage.
		-- The conversation waits here until the mailbox settles it through apply(), before anyone reads it. The triggers
		-- skip a conversation already queued instead of using OR IGNORE: a trigger fired from an upsert (the conversation
		-- projection) takes the upsert's conflict handling, and a duplicate would abort the statement.
		CREATE TABLE conversation_settle_queue (conversation_id TEXT PRIMARY KEY) WITHOUT ROWID;
		CREATE TRIGGER settle_on_delivery AFTER UPDATE OF status ON outbound_deliveries WHEN NEW.status IS NOT OLD.status
		BEGIN ${QUEUE("SELECT COALESCE(thread_id, id) FROM emails WHERE id = NEW.email_id")} END;
		CREATE TRIGGER settle_on_bounce_insert AFTER INSERT ON outbound_delivery_attempts WHEN NEW.provider_state = 'bounced'
		BEGIN ${QUEUE(BOUNCED)} END;
		CREATE TRIGGER settle_on_bounce_update AFTER UPDATE OF provider_state ON outbound_delivery_attempts
		WHEN NEW.provider_state IS NOT OLD.provider_state
		BEGIN ${QUEUE(BOUNCED)} END;
		CREATE TRIGGER settle_on_kind AFTER UPDATE OF folder_id ON emails WHEN NEW.folder_id IS NOT OLD.folder_id
		BEGIN ${QUEUE("COALESCE(NEW.thread_id, NEW.id)")} END;
		CREATE TRIGGER settle_on_label AFTER UPDATE OF ai_label ON conversations WHEN NEW.ai_label IS NOT OLD.ai_label
		BEGIN ${QUEUE("NEW.id")} END;
	`,
	after(sql) {
		const at = new Date().toISOString();
		const later = new Map(sql.exec<LaterRow>("SELECT * FROM later").toArray().map((row) => [row.conversation_id, row]));
		sql.exec("DROP TABLE later; DROP TABLE IF EXISTS snooze_reply_wake_queue; DROP TRIGGER IF EXISTS conversation_label_changes;");
		rebuildChangeFeed(sql);
		carryHistory(sql);

		const built = sql.exec<Built>(`SELECT c.id,
				MAX(e.folder_id = 'inbox') AS inbox, MAX(e.folder_id IN ('spam', 'suspicious')) AS junk, MAX(e.folder_id = 'archive') AS done,
				MAX(e.folder_id = 'trash') AS trash, MAX(e.folder_id = 'snoozed') AS snoozed,
				MIN(CASE WHEN e.folder_id = 'snoozed' THEN e.snoozed_until END) AS snoozed_until,
				COALESCE(c.follow_up_dismissed_at >= MAX(CASE WHEN e.folder_id IN ('sent', 'outbox') THEN e.date END), 0) AS dismissed
			FROM conversations c JOIN emails e ON COALESCE(e.thread_id, e.id) = c.id
			WHERE e.folder_id NOT IN ('draft', '_cancelled_outbound') AND NOT ${trashedDraft("e.")}
			GROUP BY c.id`).toArray();
		const places = new Map(built.map((row) => [row.id, placeFrom(row, later.get(row.id))]));

		// Each message keeps only its kind. The feed and search index see no change: the mail itself did not change.
		withoutTriggers(sql, ["mailbox_changes_emails_update", "emails_search_update"], () => sql.exec(`
			UPDATE emails SET folder_id = CASE
				WHEN ${trashedDraft("")} THEN '_cancelled_outbound'
				WHEN previous_folder_id IN ('sent', 'outbox') OR snooze_source_folder_id IN ('sent', 'outbox')
					OR recipient_memory_origin = 'accepted_outbound' OR id IN (SELECT email_id FROM outbound_deliveries)
					OR lower(COALESCE(sender, '')) = (SELECT lower(sender) FROM emails WHERE folder_id IN ('sent', 'outbox')
						GROUP BY lower(sender) ORDER BY COUNT(*) DESC LIMIT 1)
				THEN 'sent'
				WHEN previous_folder_id = 'draft' OR snooze_source_folder_id = 'draft' THEN 'draft'
				ELSE 'inbox' END
			WHERE folder_id NOT IN (${KINDS})`));

		// One event per conversation states where it is; then owed is decided once every conversation has its place.
		const actor = { kind: "system" as const };
		for (const [id, place] of places) {
			const kept = later.get(id);
			const state: ConversationState = { ...place, owed: "nobody", read: readNow(sql, id) };
			const seq = sql.exec<{ seq: number }>(
				`INSERT INTO conversation_events (conversation_id, batch, kind, actor_kind, actor_id, command, after, at)
					VALUES (?, '57_conversation_state', 'migrate', ?, ?, ?, ?, ?) RETURNING seq`,
				id, kept?.set_by ? "user" : "system", kept?.set_by ?? null,
				JSON.stringify({ kind: "migrate", ...(kept ? { later: kept } : {}) }),
				JSON.stringify({ place: state.place, owed: state.owed, read: state.read, laterUntil: state.laterUntil }), kept?.set_at ?? at,
			).one().seq;
			sql.exec("INSERT INTO conversation_state (conversation_id, place, owed, read, later_until, seq) VALUES (?, ?, ?, ?, ?, ?)",
				id, state.place, state.owed, state.read ? 1 : 0, state.laterUntil, seq);
		}
		apply(sql, { actor, command: { kind: "settle", reason: "message" }, conversationIds: [...places.keys()], batch: "57_conversation_state_owed", at }, historicalAutomaticMailSql);
		sql.exec("DELETE FROM conversation_settle_queue");

		sql.exec(`
			DROP INDEX IF EXISTS idx_emails_snoozed_until;
			ALTER TABLE emails DROP COLUMN snoozed_until;
			ALTER TABLE emails DROP COLUMN snooze_source_folder_id;
			ALTER TABLE emails DROP COLUMN previous_folder_id;
			ALTER TABLE emails DROP COLUMN trashed_at;
			ALTER TABLE conversations DROP COLUMN follow_up_dismissed_at;
			DELETE FROM folders WHERE id NOT IN (${KINDS});
			CREATE TRIGGER emails_kind_insert BEFORE INSERT ON emails WHEN NEW.folder_id NOT IN (${KINDS})
			BEGIN SELECT RAISE(ABORT, 'a message folder is its kind; a conversation moves only through apply()'); END;
			CREATE TRIGGER emails_kind_update BEFORE UPDATE OF folder_id ON emails
			WHEN NEW.folder_id NOT IN (${KINDS}) OR (OLD.folder_id = 'inbox' AND NEW.folder_id <> 'inbox')
			BEGIN SELECT RAISE(ABORT, 'a message folder is its kind; a conversation moves only through apply()'); END;
			CREATE TRIGGER conversation_label_changes AFTER UPDATE OF ai_label ON conversations WHEN NEW.ai_label IS NOT OLD.ai_label
			BEGIN ${CHANGE_SQL("conversation", "NEW.id", "NULL")} END;
			CREATE TRIGGER mailbox_changes_conversation_events AFTER INSERT ON conversation_events WHEN NEW.conversation_id IS NOT NULL
			BEGIN ${CHANGE_SQL("conversation", "NEW.conversation_id", "CAST(NEW.seq AS TEXT)")} END;
		`);
	},
}];

const readNow = (sql: SqlStorage, id: string) => sql.exec<{ unread: number }>(
	`SELECT EXISTS (SELECT 1 FROM emails WHERE COALESCE(thread_id, id) = ? AND COALESCE(read, 0) = 0
		AND folder_id NOT IN ('draft', '_cancelled_outbound')) AS unread`, id,
).one().unread === 0;

/**
 * The feed's resource list gains the conversation and the operation (60_operations) and loses the two label resources nothing writes since v12. SQLite
 * cannot change a CHECK in place: the triggers that write the feed are set aside, the table is copied, and they come back.
 */
function rebuildChangeFeed(sql: SqlStorage) {
	const writers = sql.exec<{ name: string }>(
		"SELECT name FROM sqlite_master WHERE type = 'trigger' AND sql LIKE '%mailbox_changes%' AND tbl_name <> 'mailbox_changes'",
	).toArray().map((row) => row.name);
	withoutTriggers(sql, writers, () => sql.exec(`
		ALTER TABLE mailbox_changes RENAME TO mailbox_changes_v56;
		CREATE TABLE mailbox_changes (
			sequence INTEGER PRIMARY KEY AUTOINCREMENT,
			schema_version INTEGER NOT NULL CHECK(schema_version = 1),
			committed_at TEXT NOT NULL,
			resource TEXT NOT NULL CHECK(resource IN (
				'message', 'attachment', 'folder', 'conversation', 'delivery', 'delivery_attempt', 'automation_rule', 'automation_run', 'operation'
			)),
			entity_id TEXT NOT NULL,
			parent_id TEXT,
			operation TEXT NOT NULL CHECK(operation IN ('created', 'updated', 'deleted'))
		);
		INSERT INTO mailbox_changes(sequence, schema_version, committed_at, resource, entity_id, parent_id, operation)
		SELECT sequence, schema_version, committed_at, resource, entity_id, parent_id, operation
		FROM mailbox_changes_v56 WHERE resource NOT IN ('label', 'message_label') ORDER BY sequence;
		DROP TABLE mailbox_changes_v56;
	`));
}

/** Old conversation activity becomes history in the event log, and leaves activity_events, which keeps the delivery and cleanup trail. */
function carryHistory(sql: SqlStorage) {
	const actions = JSON.stringify(HISTORY_ACTIONS);
	sql.exec(`
		INSERT INTO conversation_events (conversation_id, batch, kind, actor_kind, actor_id, email_id, command, at)
		SELECT
			CASE a.entity_type WHEN 'conversation' THEN a.entity_id WHEN 'thread' THEN a.entity_id
				WHEN 'email' THEN (SELECT COALESCE(e.thread_id, e.id) FROM emails e WHERE e.id = a.entity_id) END,
			'history:' || a.id,
			CASE a.action WHEN 'teammate_replied' THEN 'arrive' WHEN 'conversation_opened' THEN 'open' WHEN 'draft_created' THEN 'draft' ELSE 'history' END,
			a.actor_kind, a.actor_id, CASE WHEN a.entity_type = 'email' THEN a.entity_id END,
			json_object('kind', CASE a.action WHEN 'teammate_replied' THEN 'arrive' WHEN 'conversation_opened' THEN 'open'
				WHEN 'draft_created' THEN 'draft' ELSE 'history' END, 'action', a.action, 'entity', a.entity_type || ':' || a.entity_id,
				'metadata', CASE WHEN json_valid(a.metadata_json) THEN json(a.metadata_json) END),
			a.occurred_at
		FROM activity_events a WHERE a.action IN (SELECT value FROM json_each('${actions}'))
		ORDER BY a.occurred_at, a.id;
		DELETE FROM activity_events WHERE action IN (SELECT value FROM json_each('${actions}'));
		INSERT INTO conversation_events (conversation_id, batch, kind, actor_kind, actor_id, email_id, command, at)
		SELECT COALESCE(e.thread_id, e.id), 'history:' || d.id, 'arrive', d.actor_kind, d.actor_id, e.id,
			json_object('kind', 'arrive', 'emailId', e.id, 'arrival', 'sent'), COALESCE(d.sent_at, d.created_at)
		FROM outbound_deliveries d JOIN emails e ON e.id = d.email_id
		WHERE d.status = 'sent' AND d.actor_kind = 'user' AND d.kind <> 'bulk'
		ORDER BY COALESCE(d.sent_at, d.created_at), d.id;
	`);
}
