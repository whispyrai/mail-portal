import { classifyMessage } from "../lib/classify-message.ts";
import { mailWritingText } from "../lib/ai/writing.ts";
import { apply } from "./commands.ts";
import type { Migration } from "./migrations.ts";
import type { AiLabel } from "../../shared/conversation.ts";

const newId = "COALESCE(NEW.thread_id, NEW.id)";
const oldId = "COALESCE(OLD.thread_id, OLD.id)";
const dirty = (id: string) => `INSERT INTO conversation_ledger_dirty SELECT ${id}
	WHERE NOT EXISTS (SELECT 1 FROM conversation_ledger_dirty WHERE conversation_id = ${id});
	INSERT INTO conversation_settle_queue SELECT ${id}
	WHERE NOT EXISTS (SELECT 1 FROM conversation_settle_queue WHERE conversation_id = ${id});`;

const currentTriage = (conversation: string) => `UPDATE conversations
	SET (ai_label_email_id, ai_label) = (
		SELECT e.id, json_extract(e.classification, '$.label') FROM emails e
		WHERE COALESCE(e.thread_id, e.id) = +${conversation} AND e.folder_id IN ('inbox', 'sent')
		ORDER BY e.date DESC, e.id DESC LIMIT 1
	)
	WHERE id = ${conversation}`;

export function messageUnderstandingMigrations(recomputeConversation: (id: string) => string): Migration[] {
	return [{
	name: "58_message_understanding",
	sql: `
		ALTER TABLE emails ADD COLUMN classification TEXT;
		ALTER TABLE emails ADD COLUMN ledger_annotation TEXT;
		CREATE TABLE message_classification_queue (
			email_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, queued_at TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0
		) WITHOUT ROWID;
		INSERT INTO message_classification_queue (email_id, conversation_id, queued_at, attempts)
			SELECT email_id, conversation_id, queued_at, attempts FROM ai_label_queue WHERE outgoing = 0;
		DROP TRIGGER emails_ai_label_queue;
		DROP TABLE ai_label_queue;
		CREATE TRIGGER classify_live_message AFTER INSERT ON emails WHEN NEW.recipient_memory_origin = 'live_inbound' BEGIN
			INSERT INTO message_classification_queue (email_id, conversation_id, queued_at)
			VALUES (NEW.id, ${newId}, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
		END;
		DROP TRIGGER emails_conversation_insert;
		CREATE TRIGGER emails_conversation_insert AFTER INSERT ON emails BEGIN
			${recomputeConversation(newId)}
		END;
		DROP TRIGGER conversation_triage_insert;
		DROP TRIGGER conversation_triage_update;
		CREATE TRIGGER conversation_triage_insert AFTER INSERT ON conversations BEGIN
			${currentTriage("NEW.id")};
		END;
		CREATE TRIGGER conversation_triage_update AFTER UPDATE OF latest_email_id, latest_folder_id, category, message_count ON conversations BEGIN
			${currentTriage("NEW.id")};
		END;
		CREATE TABLE conversation_ledger (
			conversation_id TEXT PRIMARY KEY, data TEXT NOT NULL CHECK(json_valid(data)), event_seq INTEGER NOT NULL
		) WITHOUT ROWID;
		CREATE TABLE conversation_ledger_dirty (conversation_id TEXT PRIMARY KEY) WITHOUT ROWID;
		CREATE TRIGGER ledger_message_update AFTER UPDATE OF folder_id, thread_id, body, ledger_annotation ON emails
		WHEN (OLD.folder_id IN ('inbox', 'sent') OR NEW.folder_id IN ('inbox', 'sent'))
			AND (OLD.folder_id IS NOT NEW.folder_id OR OLD.thread_id IS NOT NEW.thread_id OR OLD.body IS NOT NEW.body OR OLD.ledger_annotation IS NOT NEW.ledger_annotation)
		BEGIN
			${dirty(oldId)}
			${dirty(newId)}
		END;
		CREATE TRIGGER ledger_message_delete AFTER DELETE ON emails
		WHEN OLD.folder_id IN ('inbox', 'sent') BEGIN ${dirty(oldId)} END;
		CREATE TRIGGER ledger_conversation_delete AFTER DELETE ON conversations BEGIN
			DELETE FROM conversation_ledger WHERE conversation_id = OLD.id;
			DELETE FROM conversation_ledger_dirty WHERE conversation_id = OLD.id;
		END;
		CREATE TABLE message_understanding_backfill (email_id TEXT PRIMARY KEY) WITHOUT ROWID;
	`,
	// Every message is understood after the upgrade, a chunk per alarm (backfillMessageUnderstanding), never on the first
	// open: until a message's turn its conversation lists from today's category, then lists again. Ledgers rebuild on read.
	after(sql) {
		sql.exec(`INSERT INTO message_understanding_backfill SELECT id FROM emails WHERE classification IS NULL;
			INSERT OR IGNORE INTO conversation_ledger_dirty SELECT id FROM conversations;`);
	},
	}];
}

/** Messages understood per pass: about a tenth of a second of work, so a pass never holds a read up for long. */
export const BACKFILL_CHUNK = 60;

/**
 * Understand the next `limit` messages of the upgrade's backfill, newest first: classify each, re-read its conversation's triage, put
 * a lookalike conversation in Junk, and settle the conversations (their lists and who owes follow). True while more wait.
 */
export function backfillMessageUnderstanding(sql: SqlStorage, limit = BACKFILL_CHUNK): boolean {
	const messages = sql.exec<BackfillMessage & { missing: number }>(`SELECT b.email_id AS id, e.id IS NULL AS missing, e.sender, e.sender_name, e.subject,
			substr(e.body, 1, 24000) AS body, e.raw_headers, e.folder_id, e.classification IS NOT NULL AS done, COALESCE(e.thread_id, e.id) AS conversation_id,
			c.ai_label AS prior_label
		FROM message_understanding_backfill b LEFT JOIN emails e ON e.id = b.email_id
		LEFT JOIN conversations c ON c.id = COALESCE(e.thread_id, e.id) AND c.ai_label_email_id = e.id
		ORDER BY e.date DESC, b.email_id LIMIT ?`, limit).toArray();
	if (!messages.length) return false;
	const conversations = new Set<string>();
	for (const email of messages) {
		sql.exec("DELETE FROM message_understanding_backfill WHERE email_id = ?", email.id);
		if (email.missing || email.done) continue;
		const classification = classifyMessage({
			sender: email.sender ?? "", senderName: email.sender_name ?? undefined, subject: email.subject ?? "",
			body: mailWritingText(email.body ?? ""), rawHeaders: email.raw_headers,
		}, email.folder_id !== "inbox");
		if (classification.needsModelLabel && email.prior_label) {
			classification.label = email.prior_label;
			classification.needsModelLabel = false;
		}
		sql.exec(`UPDATE emails SET classification = ?2,
				category = CASE WHEN folder_id = 'inbox' THEN CASE WHEN json_extract(?2, '$.kind') = 'person' THEN 'people' ELSE 'updates' END ELSE category END
			WHERE id = ?1 AND classification IS NULL`, email.id, JSON.stringify(classification));
		conversations.add(email.conversation_id);
	}
	const ids = [...conversations];
	for (const id of ids) {
		sql.exec(currentTriage("?1"), id);
		sql.exec("INSERT OR IGNORE INTO conversation_ledger_dirty (conversation_id) SELECT id FROM conversations WHERE id = ?", id);
	}
	if (ids.length) {
		const lookalikes = sql.exec<{ conversation_id: string }>(`SELECT s.conversation_id FROM conversation_state s
			JOIN emails e ON e.id = (SELECT latest.id FROM emails latest
				WHERE COALESCE(latest.thread_id, latest.id) = +s.conversation_id AND latest.folder_id IN ('inbox', 'sent')
				ORDER BY latest.date DESC, latest.id DESC LIMIT 1)
			WHERE s.conversation_id IN (SELECT value FROM json_each(?1)) AND s.place = 'inbox' AND json_extract(e.classification, '$.authenticity') = 'lookalike'`,
			JSON.stringify(ids)).toArray();
		if (lookalikes.length) apply(sql, { actor: { kind: "system" }, batch: "58_quarantine_lookalikes",
			command: { kind: "place", place: "junk" }, conversationIds: lookalikes.map(({ conversation_id }) => conversation_id) });
		apply(sql, { actor: { kind: "system" }, batch: "58_message_understanding",
			command: { kind: "settle", reason: "message" }, conversationIds: ids });
	}
	return sql.exec("SELECT 1 FROM message_understanding_backfill LIMIT 1").toArray().length > 0;
}

/** The whole backfill at once: for tools and tests that read a mailbox right after upgrading it. */
export function drainMessageUnderstanding(sql: SqlStorage) {
	while (backfillMessageUnderstanding(sql, 500));
}

type BackfillMessage = {
	id: string; sender: string | null; sender_name: string | null; subject: string | null; conversation_id: string; done: number;
	body: string | null; raw_headers: string | null; folder_id: string; prior_label: AiLabel | null;
};
