import { Folders } from "../../shared/folders.ts";
import type { Migration } from "./migrations.ts";

/**
 * v13: the replies this mailbox prepares before anyone opens the conversation. Live mail labelled Needs Reply queues
 * its conversation here; the alarm prepares one at a time. The newest conversations already owed a reply when this
 * lands are queued once, so a restored or upgraded mailbox opens them with a ready draft too.
 */
export const preparedReplyMigrations: Migration[] = [{
	name: "56_prepared_reply_queue",
	sql: `
		CREATE TABLE prepared_reply_queue (
			conversation_id TEXT PRIMARY KEY,
			email_id TEXT NOT NULL,
			queued_at TEXT NOT NULL
		) WITHOUT ROWID;
		INSERT INTO prepared_reply_queue (conversation_id, email_id, queued_at)
		SELECT f.conversation_id, f.latest_email_id, f.latest_at
		FROM conversation_folders f
		JOIN conversations c ON c.id = f.conversation_id
		JOIN emails e ON e.id = f.latest_email_id
		WHERE f.folder_id = '${Folders.INBOX}' AND f.category = 'people'
			AND (c.ai_label = 'needs_reply' OR c.ai_label IS NULL) AND COALESCE(c.outreach, 0) = 0
			AND NOT EXISTS(SELECT 1 FROM emails s WHERE COALESCE(s.thread_id, s.id) = f.conversation_id
				AND s.folder_id IN ('${Folders.SENT}', '${Folders.OUTBOX}') AND s.date > e.date)
		ORDER BY f.latest_at DESC LIMIT 12;
	`,
}];
