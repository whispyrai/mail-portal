import type { ConversationListRow } from "../../shared/conversation.ts";
import type { Place } from "../../shared/conversation-state.ts";
import { Folders, InternalFolders, placeOfList } from "../../shared/folders.ts";
import { messageTrust, readMessageClassification } from "../../shared/message-classification.ts";
import { senderDisplaySql, SNIPPET_LENGTH, snippetSourceSql } from "../lib/list-projection.ts";
import { htmlToSnippet } from "../lib/push/payload.ts";

/**
 * What a list row is (list-engine.ts reads which rows): the conversation's state, the message it shows and its summary,
 * so the app holds one copy of each conversation's state.
 */

/** Mail this mailbox wrote: a row names the people it is with, never the mailbox itself ("Contact, Sara Adel"). */
const OWN_MAIL = [InternalFolders.RETIRED_OUTBOUND, Folders.SENT, Folders.DRAFT, Folders.OUTBOX].map((folder) => `'${folder}'`).join(", ");

/** Who on the team last replied in the conversation, and when: the newest send a person made that went out. */
const lastHandledSql = (column: "ev.actor_id" | "handled.date") => `(SELECT ${column} FROM conversation_events ev
	JOIN emails handled ON handled.id = ev.email_id AND handled.folder_id = '${Folders.SENT}'
	WHERE ev.conversation_id = page.conversation_id AND ev.kind = 'arrive' AND ev.actor_kind = 'user'
	ORDER BY ev.seq DESC LIMIT 1)`;

const lastSentSql = (column: "date" | "body") => `(SELECT s.${column} FROM emails s
	WHERE COALESCE(s.thread_id, s.id) = +page.conversation_id AND s.folder_id = '${Folders.SENT}'
	ORDER BY s.date DESC LIMIT 1)`;

/**
 * Why a conversation in Junk is there: a person reported it, its sender is blocked, or neither. A block moves mail with
 * the same command as a report, so its batch tells them apart.
 */
export const junkReasonSql = (conversationId: string, sender: string) => `(SELECT CASE
		WHEN ev.kind = 'place' AND ev.actor_kind = 'user' AND NOT EXISTS (
			SELECT 1 FROM conversation_events block WHERE block.batch = ev.batch AND block.kind = 'team') THEN 'reported'
		WHEN EXISTS (SELECT 1 FROM sender_decisions d WHERE d.address = ${sender} AND d.decision = 'blocked') THEN 'blocked'
		ELSE 'junk' END
	FROM conversation_events ev
	WHERE ev.conversation_id = ${conversationId} AND ev.undoes IS NULL
		AND json_extract(ev.after, '$.place') = 'junk' AND json_extract(ev.before, '$.place') IS NOT 'junk'
	ORDER BY ev.seq DESC LIMIT 1)`;

/** A page row's message (`e`), conversation summary (`c`) and state (`st`). */
export const ROW_JOINS = `JOIN emails e ON e.id = page.latest_email_id JOIN conversations c ON c.id = page.conversation_id
	LEFT JOIN conversation_state st ON st.conversation_id = page.conversation_id`;

/**
 * One list row: the conversation's state, its newest message in the list (`e`) and its summary (`c`). Participants and
 * attachments come through idx_emails_conversation; the unary + drops the column's TEXT affinity so that index applies.
 */
export const CONVERSATION_ROW_COLUMNS = `
	e.id, e.subject, e.sender, e.sender_name, e.recipient, e.date,
	e.read, e.thread_id, e.folder_id, e.classification,
	page.conversation_id, e.in_reply_to, e.email_references,
	st.place, st.owed, st.seq AS state_seq,
	CASE WHEN st.place = 'junk' THEN ${junkReasonSql("page.conversation_id", "e.sender")} END AS junk_reason,
	${snippetSourceSql("e")} AS snippet,
	c.message_count - COALESCE((SELECT d.message_count FROM conversation_folders d
	 WHERE d.conversation_id = page.conversation_id AND d.folder_id = '${Folders.DRAFT}'), 0) AS thread_count,
	COALESCE(st.read = 0, e.read = 0) AS thread_unread_count,
	c.category, c.ai_label,
	CASE WHEN c.brief_line_email_id = c.latest_email_id THEN c.brief_line END AS brief_line,
	(SELECT GROUP_CONCAT(DISTINCT p.sender) FROM emails p
	 WHERE COALESCE(p.thread_id, p.id) = +page.conversation_id AND p.folder_id NOT IN (${OWN_MAIL})) AS participants,
	(SELECT GROUP_CONCAT(DISTINCT ${senderDisplaySql("p")}) FROM emails p
	 WHERE COALESCE(p.thread_id, p.id) = +page.conversation_id AND p.folder_id NOT IN (${OWN_MAIL})) AS participant_names,
	EXISTS(SELECT 1 FROM emails p JOIN attachments a ON a.email_id = p.id
	 WHERE COALESCE(p.thread_id, p.id) = +page.conversation_id AND p.folder_id <> '${InternalFolders.RETIRED_OUTBOUND}') AS has_attachments,
	EXISTS(SELECT 1 FROM conversation_folders d
	 WHERE d.conversation_id = page.conversation_id AND d.folder_id = '${Folders.DRAFT}') AS has_draft,
	${lastHandledSql("ev.actor_id")} AS last_handled_by,
	${lastHandledSql("handled.date")} AS last_handled_at,
	CASE WHEN ${lastHandledSql("ev.actor_id")} IS NULL THEN ${lastSentSql("date")} END AS imported_sent_at,
	CASE WHEN ${lastHandledSql("ev.actor_id")} IS NULL THEN substr(${lastSentSql("body")}, -1800) END AS imported_signature_candidate`;

/** The mail we wrote of one kind (Sent, Outbox), a campaign's copies tagged with it. Sent leaves out what is in Junk or Trash. */
export const ownMailRows = (kind: typeof Folders.SENT | typeof Folders.OUTBOX) => `
	SELECT f.conversation_id, f.latest_at, f.latest_email_id,
		CASE WHEN d.idempotency_key GLOB 'bulk:*:*'
			THEN substr(d.idempotency_key, 6, instr(substr(d.idempotency_key, 6), ':') - 1) END AS bulk_job_id
	FROM conversation_folders f
	LEFT JOIN outbound_deliveries d ON d.email_id = f.latest_email_id AND d.kind = 'bulk'
	WHERE f.folder_id = '${kind}' AND NOT EXISTS (
		SELECT 1 FROM conversation_state away WHERE away.conversation_id = f.conversation_id AND away.place IN ('junk', 'trash'))`;

/**
 * The messages a list names, as a condition on `alias`: the mail they sent in a place's conversations, or the mail we
 * wrote of one kind (Sent, Drafts, Outbox). Any other name holds nothing.
 */
export function messagesOfListSql(alias: string, list: string) {
	const place = placeOfList(list);
	if (place) {
		return `(${alias}.folder_id = '${Folders.INBOX}' AND COALESCE(${alias}.thread_id, ${alias}.id) IN (
			SELECT conversation_id FROM conversation_state WHERE place = '${place}'))`;
	}
	return [Folders.SENT, Folders.DRAFT, Folders.OUTBOX].includes(list as never) ? `${alias}.folder_id = '${list}'` : "0";
}

/** Shape list rows: booleans, snippet, sender trust, and Urgent while a critical account notice is in the Inbox. */
export function conversationRows(rows: Record<string, SqlStorageValue>[]): ConversationListRow[] {
	return rows.map(({ state_seq, place, junk_reason, ...row }: any) => ({
		...row,
		place: place as Place | null,
		state_seq: state_seq === null || state_seq === undefined ? null : Number(state_seq),
		sender_trust: messageTrust({ ...row, place, junk_reason }),
		...(place === "inbox" && readMessageClassification(row.classification)?.critical ? { urgent: true } : {}),
		read: !!row.read,
		thread_count: row.thread_count || 1,
		thread_unread_count: row.thread_unread_count || 0,
		participants: row.participants || row.sender,
		participant_names: row.participant_names || row.sender,
		has_attachments: !!row.has_attachments,
		snippet: htmlToSnippet(row.snippet, SNIPPET_LENGTH),
		has_draft: !!row.has_draft,
	}));
}
