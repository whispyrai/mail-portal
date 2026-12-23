import { placeInLists } from "./membership.ts";
import type { Migration } from "./migrations.ts";

const BATCH = "64_inbox_by_date";

/** A state row is written only together with the event that explains it: the newest event of that conversation, with the same after. */
const MATCHES_EVENT = `EXISTS (
	SELECT 1 FROM conversation_events e
	WHERE e.seq = NEW.seq AND e.conversation_id = NEW.conversation_id
		AND NOT EXISTS (SELECT 1 FROM conversation_events n WHERE n.conversation_id = NEW.conversation_id AND n.seq > NEW.seq)
		AND json_extract(e.after, '$.place') = NEW.place AND json_extract(e.after, '$.owed') = NEW.owed
		AND json_extract(e.after, '$.read') = NEW.read
)`;

/**
 * The Inbox is one list by date and Later is gone. A conversation waiting in Later is in the Inbox, unread; the state
 * loses the place and its time. The stored lists are built again from the mail and the state, keeping only what a row's
 * position needs. No mail changes but the read flag of what waited in Later. The SQL stands alone: the release that goes
 * back (scripts/back-to-sorted-inbox.sql) runs it without this file's `after`.
 */
export const inboxByDateMigrations: Migration[] = [{
	name: BATCH,
	sql: `
		INSERT INTO conversation_events (conversation_id, batch, kind, actor_kind, command, before, after, at)
		SELECT conversation_id, '${BATCH}', 'migrate', 'system', json_object('kind', 'migrate', 'later', later_until),
			json_object('place', place, 'owed', owed, 'read', json(CASE read WHEN 1 THEN 'true' ELSE 'false' END), 'laterUntil', later_until),
			json_object('place', 'inbox', 'owed', owed, 'read', json(CASE WHEN read = 1 AND NOT EXISTS (
				SELECT 1 FROM emails e WHERE COALESCE(e.thread_id, e.id) = +conversation_id AND e.folder_id = 'inbox') THEN 'true' ELSE 'false' END)),
			strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
		FROM conversation_state WHERE place = 'later';
		UPDATE emails SET read = 0 WHERE folder_id = 'inbox' AND read = 1
			AND COALESCE(thread_id, id) IN (SELECT conversation_id FROM conversation_state WHERE place = 'later');

		CREATE TABLE conversation_state_v63 AS SELECT conversation_id, place, owed, read, seq FROM conversation_state;
		DROP TABLE conversation_state;
		CREATE TABLE conversation_state (
			conversation_id TEXT PRIMARY KEY,
			place TEXT NOT NULL CHECK(place IN ('inbox', 'done', 'junk', 'trash')),
			owed TEXT NOT NULL CHECK(owed IN ('us', 'them', 'nobody')),
			read INTEGER NOT NULL CHECK(read IN (0, 1)),
			seq INTEGER NOT NULL
		) WITHOUT ROWID;
		INSERT INTO conversation_state (conversation_id, place, owed, read, seq)
		SELECT s.conversation_id, CASE s.place WHEN 'later' THEN 'inbox' ELSE s.place END, s.owed, COALESCE(json_extract(moved.after, '$.read'), s.read), COALESCE(moved.seq, s.seq)
		FROM conversation_state_v63 s LEFT JOIN conversation_events moved ON moved.batch = '${BATCH}' AND moved.conversation_id = s.conversation_id;
		DROP TABLE conversation_state_v63;
		CREATE INDEX idx_conversation_state_place ON conversation_state(place, owed);
		CREATE TRIGGER conversation_state_insert_by_event BEFORE INSERT ON conversation_state WHEN NOT ${MATCHES_EVENT}
		BEGIN SELECT RAISE(ABORT, 'conversation_state changes only through apply()'); END;
		CREATE TRIGGER conversation_state_update_by_event BEFORE UPDATE ON conversation_state WHEN NOT ${MATCHES_EVENT}
		BEGIN SELECT RAISE(ABORT, 'conversation_state changes only through apply()'); END;
		CREATE TRIGGER conversation_state_kept BEFORE DELETE ON conversation_state
		BEGIN SELECT RAISE(ABORT, 'a conversation keeps its state row'); END;
		CREATE TRIGGER semantic_sources_leave_with_conversation AFTER UPDATE OF place ON conversation_state
		WHEN NEW.place IN ('junk', 'trash') AND OLD.place NOT IN ('junk', 'trash')
		BEGIN
			DELETE FROM semantic_sources WHERE message_id IN (SELECT id FROM emails WHERE COALESCE(thread_id, id) = NEW.conversation_id);
			DELETE FROM semantic_attachment_extractions WHERE message_id IN (SELECT id FROM emails WHERE COALESCE(thread_id, id) = NEW.conversation_id);
		END;
		DELETE FROM alarm_lane_failures WHERE lane = 'later';

		DROP TRIGGER lists_on_first_send;
		DROP INDEX idx_emails_sender_address;
		DROP TABLE conversation_lists;
		CREATE TABLE conversation_lists (
			conversation_id TEXT PRIMARY KEY,
			list TEXT NOT NULL CHECK(list IN ('inbox', 'outgoing', 'done', 'junk', 'trash')),
			sort_at TEXT NOT NULL,
			email_id TEXT NOT NULL
		) WITHOUT ROWID;
		CREATE INDEX idx_conversation_lists_order ON conversation_lists(list, sort_at DESC, conversation_id);
	`,
	after(sql) {
		placeInLists(sql, sql.exec<{ id: string }>("SELECT conversation_id AS id FROM conversation_state").toArray().map((row) => row.id));
	},
}];
