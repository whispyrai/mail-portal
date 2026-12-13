import { classifyMessage } from "../lib/classify-message.ts";
import { mailWritingText } from "../lib/ai/writing.ts";
import { apply } from "./commands.ts";
import { rebuildConversationLedger } from "./conversation-ledger.ts";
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
	`,
	after(sql) {
		let after: string | null = null;
		for (;;) {
			const messages: BackfillMessage[] = sql.exec<BackfillMessage>(`SELECT e.id, e.sender, e.sender_name, e.subject, substr(e.body, 1, 24000) AS body,
				e.raw_headers, e.folder_id, c.ai_label AS prior_label
				FROM emails e LEFT JOIN conversations c ON c.id = COALESCE(e.thread_id, e.id) AND c.ai_label_email_id = e.id
				WHERE e.id > COALESCE(?, '') AND e.classification IS NULL ORDER BY e.id LIMIT 40`, after).toArray();
			if (!messages.length) break;
			after = messages.at(-1)!.id;
			for (const email of messages) {
				const classification = classifyMessage({
					sender: email.sender ?? "", senderName: email.sender_name ?? undefined, subject: email.subject ?? "",
					body: mailWritingText(email.body ?? ""), rawHeaders: email.raw_headers,
				}, email.folder_id !== "inbox");
				if (classification.needsModelLabel && email.prior_label) {
					classification.label = email.prior_label;
					classification.needsModelLabel = false;
				}
				sql.exec("UPDATE emails SET classification = ? WHERE id = ?", JSON.stringify(classification), email.id);
			}
		}
		sql.exec(`UPDATE emails SET category = CASE WHEN json_extract(classification, '$.kind') = 'person' THEN 'people' ELSE 'updates' END
			WHERE folder_id = 'inbox' AND category IS NOT CASE WHEN json_extract(classification, '$.kind') = 'person' THEN 'people' ELSE 'updates' END`);
		const conversations = sql.exec<{ id: string; seq: number }>(`SELECT c.id,
			COALESCE((SELECT MAX(seq) FROM conversation_events ev WHERE ev.conversation_id = c.id), 0) AS seq FROM conversations c`).toArray();
		for (const { id, seq } of conversations) {
			sql.exec(currentTriage("?1"), id);
			rebuildConversationLedger(sql, id, seq);
		}
		const lookalikes = sql.exec<{ conversation_id: string }>(`SELECT s.conversation_id FROM conversation_state s
			JOIN emails e ON e.id = (SELECT latest.id FROM emails latest
				WHERE COALESCE(latest.thread_id, latest.id) = +s.conversation_id AND latest.folder_id IN ('inbox', 'sent')
				ORDER BY latest.date DESC, latest.id DESC LIMIT 1)
			WHERE s.place = 'inbox' AND json_extract(e.classification, '$.authenticity') = 'lookalike'`).toArray();
		if (lookalikes.length) apply(sql, { actor: { kind: "system" }, batch: "58_quarantine_lookalikes",
			command: { kind: "place", place: "junk" }, conversationIds: lookalikes.map(({ conversation_id }) => conversation_id) });
		apply(sql, { actor: { kind: "system" }, batch: "58_message_understanding",
			command: { kind: "settle", reason: "message" }, conversationIds: conversations.map(({ id }) => id) });
	},
	}];
}

type BackfillMessage = {
	id: string; sender: string | null; sender_name: string | null; subject: string | null;
	body: string | null; raw_headers: string | null; folder_id: string; prior_label: AiLabel | null;
};
