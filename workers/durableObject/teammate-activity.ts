import { Folders } from "../../shared/folders.ts";
import type { MailboxFeed } from "../../shared/mailbox-change-feed.ts";

/** A teammate's open of one conversation is kept once per this long. */
const REOPEN_MS = 10 * 60_000;
/** Opens older than this no longer tell anyone who is on a conversation. */
const OPENS_SPAN_MS = 24 * 60 * 60_000;
const MAX_ENTRIES = 200;

export type ActivityRow = { conversationId: string; userId: string; kind: "opened" | "draft"; at: string };
/** A mailbox's feed slice as the mailbox writes it: activity by user id, named by the feed route. */
export type MailboxFeedSlice = Omit<MailboxFeed, "activity"> & { activity?: { version: string; rows: ActivityRow[] } };

/**
 * Someone opened a conversation on a shared mailbox: kept in the activity log, so a teammate signing in later still
 * reads "Ibrahem opened this 10 min ago".
 */
export function recordOpen(sql: SqlStorage, userId: string, conversationId: string, now: number) {
	const recent = sql.exec(
		`SELECT 1 FROM activity_events WHERE entity_type = 'conversation' AND entity_id = ? AND action = 'conversation_opened' AND actor_id = ? AND occurred_at > ? LIMIT 1`,
		conversationId, userId, new Date(now - REOPEN_MS).toISOString(),
	).toArray();
	if (recent.length) return;
	sql.exec(
		`INSERT INTO activity_events (id, actor_kind, actor_id, action, entity_type, entity_id, metadata_json, occurred_at)
			VALUES (?, 'user', ?, 'conversation_opened', 'conversation', ?, '{}', ?)`,
		crypto.randomUUID(), userId, conversationId, new Date(now).toISOString(),
	);
}

/**
 * Who opened which conversation in the last day and whose unsent drafts sit in which, newest first, with a version
 * that changes whenever the list does (the feed resends it only then).
 */
export function readActivity(sql: SqlStorage, now: number): { version: string; rows: ActivityRow[] } {
	const rows = sql.exec<ActivityRow>(
		`SELECT entity_id AS conversationId, actor_id AS userId, 'opened' AS kind, MAX(occurred_at) AS at FROM activity_events
			WHERE action = 'conversation_opened' AND occurred_at > ? AND actor_id IS NOT NULL GROUP BY entity_id, actor_id
		UNION ALL
		SELECT COALESCE(e.thread_id, e.id), a.actor_id, 'draft', MAX(e.date) FROM emails e
			JOIN activity_events a ON a.entity_type = 'email' AND a.entity_id = e.id AND a.action = 'draft_created' AND a.actor_kind = 'user'
			WHERE e.folder_id = '${Folders.DRAFT}' AND a.actor_id IS NOT NULL GROUP BY 1, 2
		ORDER BY at DESC LIMIT ${MAX_ENTRIES}`,
		new Date(now - OPENS_SPAN_MS).toISOString(),
	).toArray();
	let hash = 2166136261;
	for (const row of rows) for (const char of `${row.conversationId}\n${row.userId}\n${row.kind}\n${row.at}\n`) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
	return { version: (hash >>> 0).toString(36), rows };
}
