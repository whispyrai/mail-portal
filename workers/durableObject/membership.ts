import { latestLiveSql } from "./state.ts";

/**
 * Where each conversation is listed, stored: one conversation_lists row per conversation with a state, holding its list
 * (shared/lists.ts Membership), its time there and the message its row shows. apply() keeps it for every conversation a
 * command touches; facts that change outside apply() queue the conversation for settling, which also lists it again.
 */
const PLACE = `INSERT INTO conversation_lists (conversation_id, list, sort_at, email_id)
	SELECT s.conversation_id,
		CASE WHEN s.place <> 'inbox' THEN s.place WHEN received.id IS NULL THEN 'outgoing' ELSE 'inbox' END,
		CASE WHEN s.place = 'inbox' AND received.id IS NOT NULL THEN received.date ELSE COALESCE(live.date, c.latest_at, '') END,
		CASE WHEN s.place = 'inbox' AND received.id IS NOT NULL THEN received.id ELSE COALESCE(live.id, c.latest_email_id, '') END
	FROM json_each(?1) ids
	JOIN conversation_state s ON s.conversation_id = ids.value
	LEFT JOIN conversations c ON c.id = s.conversation_id
	LEFT JOIN emails live ON live.id = (${latestLiveSql("s.conversation_id")})
	LEFT JOIN emails received ON received.id = (SELECT r.id FROM emails r WHERE COALESCE(r.thread_id, r.id) = +s.conversation_id AND r.folder_id = 'inbox'
		ORDER BY r.date DESC, r.id DESC LIMIT 1)
	WHERE true
	ON CONFLICT(conversation_id) DO UPDATE SET list = excluded.list, sort_at = excluded.sort_at, email_id = excluded.email_id`;

/** List `conversationIds` again from their mail and state as they are now. */
export function placeInLists(sql: SqlStorage, conversationIds: string[]) {
	if (conversationIds.length && listsBuilt(sql)) sql.exec(PLACE, JSON.stringify([...new Set(conversationIds)]));
}

const built = new WeakSet<SqlStorage>();
/** Migration 57 replays apply() before the table exists; 64 then lists every conversation. */
function listsBuilt(sql: SqlStorage) {
	if (built.has(sql)) return true;
	if (!sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'conversation_lists'").toArray().length) return false;
	built.add(sql);
	return true;
}
