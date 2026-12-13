import { placeInLists } from "./membership.ts";
import type { Migration } from "./migrations.ts";

/** Queue the conversation `id` names for settling, once (the same guard as the queue's other triggers). */
const QUEUE = (select: string) => `INSERT INTO conversation_settle_queue SELECT id FROM (${select}) picked
	WHERE id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM conversation_settle_queue q WHERE q.conversation_id = picked.id);`;

/**
 * Stored list membership (C1). Every conversation with a state gets the one list it reads in and the facts that decided
 * it; the list query becomes an index scan. Facts that change outside apply() queue the conversation for settling, and
 * settling lists it again: a message's kind or classification (its outreach answer too), and a first message we send to
 * someone who was a new sender. Nothing is removed; the table is built from what is there.
 */
export const conversationListMigrations: Migration[] = [{
	name: "59_conversation_lists",
	sql: `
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

		CREATE TRIGGER lists_on_category AFTER UPDATE OF category ON emails WHEN NEW.category IS NOT OLD.category
		BEGIN ${QUEUE("SELECT COALESCE(NEW.thread_id, NEW.id) AS id")} END;
		CREATE TRIGGER lists_on_classification AFTER UPDATE OF classification ON emails WHEN NEW.classification IS NOT OLD.classification
		BEGIN ${QUEUE("SELECT COALESCE(NEW.thread_id, NEW.id) AS id")} END;
		CREATE TRIGGER lists_on_first_send AFTER INSERT ON recipient_interactions WHEN NEW.direction = 'sent'
		BEGIN ${QUEUE("SELECT conversation_id AS id FROM conversation_lists WHERE address = lower(trim(NEW.address)) AND list = 'new-senders'")} END;
	`,
	after(sql) {
		const ids = sql.exec<{ id: string }>("SELECT conversation_id AS id FROM conversation_state").toArray().map((row) => row.id);
		placeInLists(sql, ids, new Date().toISOString());
	},
}];
