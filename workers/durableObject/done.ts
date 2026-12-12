import { Folders } from "../../shared/folders.ts";

/**
 * Done is one fact about a conversation: none of it waits in the Inbox, and it is off Waiting on Them until we write in
 * it again. Move to Inbox undoes both, for a conversation marked Done or one sitting in Junk.
 */

const conversationOf = "COALESCE(thread_id, id)";

/** Take conversations off Waiting on Them (done) or put them back on it. */
function setWaitingCleared(sql: SqlStorage, conversationIds: string[], cleared: boolean, at: string) {
	for (const id of conversationIds) sql.exec("UPDATE conversations SET follow_up_dismissed_at = ? WHERE id = ?", cleared ? at : null, id);
}

/** Any move into Done clears Waiting on Them for those conversations too; a move from Done back to the Inbox restores it. */
export function followMove(sql: SqlStorage, emailIds: string[], fromFolderId: string, toFolderId: string, at = new Date().toISOString()) {
	const cleared = toFolderId === Folders.ARCHIVE;
	if (!cleared && !(fromFolderId === Folders.ARCHIVE && toFolderId === Folders.INBOX)) return;
	const conversations = emailIds.flatMap((id) => sql.exec<{ id: string }>(`SELECT ${conversationOf} AS id FROM emails WHERE id = ?`, id).toArray().map((row) => row.id));
	setWaitingCleared(sql, [...new Set(conversations)], cleared, at);
}

/** Done with a whole conversation, or back to the Inbox from Done or Junk. */
export function setConversationDone(sql: SqlStorage, conversationId: string, done: boolean, at = new Date().toISOString()) {
	const from = done ? [Folders.INBOX] : [Folders.ARCHIVE, Folders.JUNK];
	sql.exec(
		`UPDATE emails SET folder_id = ?, previous_folder_id = NULL, trashed_at = NULL
			WHERE ${conversationOf} = ? AND folder_id IN (${from.map(() => "?").join(", ")})`,
		done ? Folders.ARCHIVE : Folders.INBOX, conversationId, ...from,
	);
	setWaitingCleared(sql, [conversationId], done, at);
}

/**
 * The Done list's page: conversations with mail in Done, and conversations taken off Waiting on Them that hold only
 * what we sent (nothing to move, still ours to put back) for as long as we have not written in them since.
 */
export const DONE_ROWS_SQL = `
	SELECT conversation_id, latest_at, latest_email_id FROM conversation_folders WHERE folder_id = '${Folders.ARCHIVE}'
	UNION ALL
	SELECT f.conversation_id, f.latest_at, f.latest_email_id FROM conversation_folders f JOIN conversations c ON c.id = f.conversation_id
	WHERE f.folder_id = '${Folders.SENT}' AND c.follow_up_dismissed_at >= f.latest_at
		AND NOT EXISTS (SELECT 1 FROM conversation_folders o WHERE o.conversation_id = f.conversation_id AND o.folder_id IN ('${Folders.INBOX}', '${Folders.ARCHIVE}'))`;
