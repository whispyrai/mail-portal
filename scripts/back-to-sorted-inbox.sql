-- Going back from the Inbox by date to the release before it, keeping every message and state since. Not a shipped
-- migration: docs/wiser-go-live-runbook.md, "Going Back From The Inbox By Date", has the steps. The release that goes back
-- lists both, last in its workers/durableObject/migrations.ts, so a mailbox that never ran 64 passes through it too:
--   ...inboxByDateMigrations   (copied from the by-date release, without its `after`)
--   { name: "65_ranked_inbox_again", sql: <this file>, after: conversationListMigrations[0]!.after }
-- That release's own 59 `after` then lists every conversation again from the mail and the state.
CREATE TABLE conversation_state_v64 AS SELECT conversation_id, place, owed, read, seq FROM conversation_state;
DROP TABLE conversation_state;
CREATE TABLE conversation_state (
	conversation_id TEXT PRIMARY KEY,
	place TEXT NOT NULL CHECK(place IN ('inbox', 'later', 'done', 'junk', 'trash')),
	owed TEXT NOT NULL CHECK(owed IN ('us', 'them', 'nobody')),
	read INTEGER NOT NULL CHECK(read IN (0, 1)),
	later_until TEXT,
	seq INTEGER NOT NULL,
	CHECK((place = 'later') = (later_until IS NOT NULL))
) WITHOUT ROWID;
INSERT INTO conversation_state (conversation_id, place, owed, read, seq) SELECT conversation_id, place, owed, read, seq FROM conversation_state_v64;
DROP TABLE conversation_state_v64;
CREATE INDEX idx_conversation_state_place ON conversation_state(place, owed);
CREATE INDEX idx_conversation_state_later ON conversation_state(later_until) WHERE place = 'later';
CREATE TRIGGER conversation_state_insert_by_event BEFORE INSERT ON conversation_state WHEN NOT EXISTS (
	SELECT 1 FROM conversation_events e
	WHERE e.seq = NEW.seq AND e.conversation_id = NEW.conversation_id
AND NOT EXISTS (SELECT 1 FROM conversation_events n WHERE n.conversation_id = NEW.conversation_id AND n.seq > NEW.seq)
AND json_extract(e.after, '$.place') = NEW.place AND json_extract(e.after, '$.owed') = NEW.owed
AND json_extract(e.after, '$.read') = NEW.read AND json_extract(e.after, '$.laterUntil') IS NEW.later_until
)
BEGIN SELECT RAISE(ABORT, 'conversation_state changes only through apply()'); END;
CREATE TRIGGER conversation_state_update_by_event BEFORE UPDATE ON conversation_state WHEN NOT EXISTS (
	SELECT 1 FROM conversation_events e
	WHERE e.seq = NEW.seq AND e.conversation_id = NEW.conversation_id
AND NOT EXISTS (SELECT 1 FROM conversation_events n WHERE n.conversation_id = NEW.conversation_id AND n.seq > NEW.seq)
AND json_extract(e.after, '$.place') = NEW.place AND json_extract(e.after, '$.owed') = NEW.owed
AND json_extract(e.after, '$.read') = NEW.read AND json_extract(e.after, '$.laterUntil') IS NEW.later_until
)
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

DROP TABLE conversation_lists;
CREATE TABLE conversation_lists (
	conversation_id TEXT PRIMARY KEY,
	list TEXT NOT NULL CHECK(list IN ('needs-you', 'waiting', 'new-senders', 'everything-else', 'outgoing', 'later', 'done', 'junk', 'trash')),
	rank INTEGER NOT NULL,
	sort_at TEXT NOT NULL,
	expires_at TEXT,
	email_id TEXT NOT NULL,
	live_id TEXT NOT NULL,
	latest_at TEXT NOT NULL,
	received_id TEXT,
	received_at TEXT,
	ours_id TEXT,
	ours_at TEXT,
	address TEXT NOT NULL,
	group_key TEXT NOT NULL,
	group_name TEXT NOT NULL,
	person INTEGER NOT NULL,
	critical INTEGER NOT NULL,
	notice INTEGER NOT NULL,
	we_wrote INTEGER NOT NULL,
	outreach INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX idx_conversation_lists_order ON conversation_lists(list, rank, sort_at DESC, conversation_id);
CREATE INDEX idx_conversation_lists_later ON conversation_lists(sort_at, conversation_id) WHERE list = 'later';
CREATE INDEX idx_conversation_lists_group ON conversation_lists(list, group_key, sort_at DESC);
CREATE INDEX idx_conversation_lists_address ON conversation_lists(address);
CREATE INDEX idx_conversation_lists_expires ON conversation_lists(expires_at) WHERE expires_at IS NOT NULL;
CREATE INDEX idx_emails_sender_address ON emails(lower(trim(sender)), date) WHERE folder_id = 'inbox';
CREATE TRIGGER lists_on_first_send AFTER INSERT ON recipient_interactions WHEN NEW.direction = 'sent'
BEGIN INSERT INTO conversation_settle_queue SELECT id FROM (SELECT conversation_id AS id FROM conversation_lists WHERE address = lower(trim(NEW.address)) AND list = 'new-senders') picked
	WHERE id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM conversation_settle_queue q WHERE q.conversation_id = picked.id); END;
