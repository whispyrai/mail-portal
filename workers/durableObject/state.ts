import type { AiLabel } from "../../shared/conversation.ts";
import type { ConversationState, OwedFacts, Owed, Place } from "../../shared/conversation-state.ts";
import { Folders, InternalFolders } from "../../shared/folders.ts";
import { storedAutomaticMailSql, followUpWaitingSql } from "../lib/ai/follow-up.ts";

/**
 * Reading a conversation's state and the facts it is decided from. Only commands.ts writes conversation_state;
 * a trigger refuses any write that does not match the newest event.
 */
type StateRow = { place: Place; owed: Owed; read: number; later_until: string | null };

export const fromStateRow = (row: StateRow): ConversationState => ({
	place: row.place, owed: row.owed, read: row.read === 1, laterUntil: row.later_until,
});

export function stateOf(sql: SqlStorage, conversationId: string): ConversationState | null {
	const row = sql.exec<StateRow>("SELECT place, owed, read, later_until FROM conversation_state WHERE conversation_id = ?", conversationId).toArray()[0];
	return row ? fromStateRow(row) : null;
}

/** A message that makes up its conversation: mail received, mail sent, a send on its way. Not a draft, a retired copy or a send that failed. */
export const liveMessageSql = (e: string) => `(${e}.folder_id IN ('inbox', 'sent') OR (${e}.folder_id = 'outbox' AND EXISTS (
	SELECT 1 FROM outbound_deliveries live WHERE live.email_id = ${e}.id AND live.status IN ('queued', 'sending', 'retrying'))))`;

/** The newest live message of conversation `conversation`, through idx_emails_conversation. */
export const latestLiveSql = (conversation: string) => `SELECT latest.id FROM emails latest
	WHERE COALESCE(latest.thread_id, latest.id) = +${conversation} AND ${liveMessageSql("latest")}
	ORDER BY latest.date DESC, latest.id DESC LIMIT 1`;

/**
 * The newest message that decides who moves next: ours, or theirs that a person wrote. An out-of-office answer, a
 * bounce or a list mailing after ours leaves our message waiting.
 */
export const latestCountingSql = (conversation: string, automatic = storedAutomaticMailSql) => `SELECT latest.id FROM emails latest
	WHERE COALESCE(latest.thread_id, latest.id) = +${conversation} AND ${liveMessageSql("latest")}
		AND (latest.folder_id <> 'inbox' OR NOT ${automatic("latest")})
	ORDER BY latest.date DESC, latest.id DESC LIMIT 1`;

type FactsRow = { ours: number; machine: number; label: AiLabel | null; allowed: number; waiting: number };

/** The one read owed is decided from: the newest message a person wrote, ours or theirs, and what is known about it. */
export function owedFactsOf(sql: SqlStorage, conversationId: string, automatic = storedAutomaticMailSql): OwedFacts {
	const historical = automatic !== storedAutomaticMailSql;
	const label = historical ? "c.ai_label" : "CASE WHEN e.classification IS NULL THEN c.ai_label ELSE json_extract(e.classification, '$.label') END";
	const row = sql.exec<FactsRow>(
		`SELECT e.folder_id <> 'inbox' AS ours, COALESCE(${historical ? "c.category" : "e.category"}, e.category) = 'updates' AS machine, ${label} AS label,
			EXISTS (SELECT 1 FROM sender_decisions d WHERE d.address = e.sender AND d.decision = 'allowed') AS allowed,
			CASE WHEN e.folder_id <> 'inbox' THEN ${followUpWaitingSql("e", "?1", automatic)} ELSE 0 END AS waiting
		FROM emails e LEFT JOIN conversations c ON c.id = ?1
		WHERE e.id = (${latestCountingSql("?1", automatic)})`,
		conversationId,
	).toArray()[0];
	if (!row) return null;
	return row.ours === 1
		? { ours: true, awaitingReply: row.waiting === 1 }
		: { ours: false, machine: row.machine === 1, label: row.label, allowed: row.allowed === 1 };
}

/** Read means no unread message, drafts and retired copies aside. */
export function readOf(sql: SqlStorage, conversationId: string): boolean {
	return sql.exec<{ unread: number }>(
		`SELECT EXISTS (SELECT 1 FROM emails WHERE COALESCE(thread_id, id) = ?1 AND COALESCE(read, 0) = 0
			AND folder_id NOT IN ('draft', '_cancelled_outbound')) AS unread`,
		conversationId,
	).one().unread === 0;
}

/**
 * The conversations a new message may have answered elsewhere: ones waiting on the message's sender (a reply from them
 * in another thread answers ours), every waiting one when it is a bounce notice, or, for our own send, ones holding
 * the same message to the same people (only the newest copy waits).
 */
export function waitingTouchedBy(sql: SqlStorage, emailId: string): string[] {
	// Waiting on them means the message that counts is our newest one, so it is found without judging their replies.
	return sql.exec<{ conversation_id: string }>(
		`SELECT s.conversation_id FROM emails m, conversation_state s JOIN emails o ON o.id = (SELECT ours.id FROM emails ours
			WHERE COALESCE(ours.thread_id, ours.id) = +s.conversation_id AND ours.folder_id <> 'inbox' AND ${liveMessageSql("ours")}
			ORDER BY ours.date DESC, ours.id DESC LIMIT 1)
		WHERE m.id = ?1 AND s.owed = 'them' AND s.conversation_id <> COALESCE(m.thread_id, m.id)
			AND (CASE WHEN m.folder_id = 'inbox'
				THEN json_extract(m.classification, '$.kind') = 'bounce'
					OR (instr(COALESCE(m.sender, ''), '@') > 1 AND instr(lower(COALESCE(o.recipient, '')), lower(trim(m.sender))) > 0)
				ELSE o.recipient = m.recipient COLLATE NOCASE END)`,
		emailId,
	).toArray().map((row) => row.conversation_id);
}

/** The message an id names: itself, or for a conversation id with no message of that id, the conversation's newest. */
export function messageNamedBy(sql: SqlStorage, id: string): string | null {
	return sql.exec<{ id: string | null }>(
		`SELECT COALESCE((SELECT id FROM emails WHERE id = ?1 AND folder_id <> '${InternalFolders.RETIRED_OUTBOUND}'), (${latestLiveSql("?1")})) AS id`, id,
	).one().id;
}

/**
 * Where a link to a message leads: its conversation (the one id every link, search hit, notification and draft
 * uses) and the list it reads in, which is the conversation's place; a draft or a send on its way opens as itself.
 */
export function locationOf(sql: SqlStorage, emailId: string): { emailId: string; folderId: string; conversationId: string } | null {
	return sql.exec<{ emailId: string; folderId: string; conversationId: string }>(
		`SELECT e.id AS emailId, COALESCE(e.thread_id, e.id) AS conversationId,
			CASE WHEN e.folder_id IN ('${Folders.DRAFT}', '${Folders.OUTBOX}') THEN e.folder_id
				ELSE CASE COALESCE(s.place, 'inbox') WHEN 'done' THEN '${Folders.ARCHIVE}' WHEN 'later' THEN '${Folders.SNOOZED}'
					WHEN 'junk' THEN '${Folders.JUNK}' WHEN 'trash' THEN '${Folders.TRASH}' ELSE '${Folders.INBOX}' END END AS folderId
		FROM emails e LEFT JOIN conversation_state s ON s.conversation_id = COALESCE(e.thread_id, e.id)
		WHERE e.id = ? AND e.folder_id <> '${InternalFolders.RETIRED_OUTBOUND}'`,
		emailId,
	).toArray()[0] ?? null;
}
