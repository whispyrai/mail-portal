import type { ConversationListRow, LaterItem } from "../../shared/conversation.ts";
import type { Owed, Place } from "../../shared/conversation-state.ts";
import { Folders, InternalFolders, placeOfList } from "../../shared/folders.ts";
import { describeFollowUp, followUpContactMatchesSql } from "../lib/ai/follow-up.ts";
import { isMachineMail, listSenderTrust } from "../lib/ai/mail-signals.ts";
import { senderDisplaySql, SNIPPET_LENGTH, snippetSourceSql } from "../lib/list-projection.ts";
import { htmlToSnippet } from "../lib/push/payload.ts";
import { latestCountingSql, latestLiveSql } from "./state.ts";

/**
 * The mailbox's lists, read from conversation_state: a place's conversations (Inbox, Later, Done, Junk, Trash), Waiting
 * on Them (owed them, in the Inbox), and the mail we wrote (Sent, Drafts, Outbox). Each row carries its conversation's
 * state, so the app holds one copy of it per conversation.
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

/** A page row's message (`e`), conversation summary (`c`) and state (`st`). */
export const ROW_JOINS = `JOIN emails e ON e.id = page.latest_email_id JOIN conversations c ON c.id = page.conversation_id
	LEFT JOIN conversation_state st ON st.conversation_id = page.conversation_id`;

/**
 * One list row: the conversation's state, its newest message in the list (`e`) and its summary (`c`). Participants and
 * attachments come through idx_emails_conversation; the unary + drops the column's TEXT affinity so that index applies.
 */
export const CONVERSATION_ROW_COLUMNS = `
	e.id, e.subject, e.sender, e.sender_name, e.recipient, e.date,
	e.read, e.thread_id, e.folder_id, e.raw_headers,
	page.conversation_id, e.in_reply_to, e.email_references,
	st.place, st.owed, st.later_until, st.seq AS state_seq,
	${snippetSourceSql("e")} AS snippet,
	c.message_count - COALESCE((SELECT d.message_count FROM conversation_folders d
	 WHERE d.conversation_id = page.conversation_id AND d.folder_id = '${Folders.DRAFT}'), 0) AS thread_count,
	c.unread_count - COALESCE((SELECT d.unread_count FROM conversation_folders d
	 WHERE d.conversation_id = page.conversation_id AND d.folder_id = '${Folders.DRAFT}'), 0) AS thread_unread_count,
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

/** A place's conversations, newest first, each shown by its newest message that is not a draft or a failed send. */
export const PLACE_PAGE_SQL = `WITH page AS MATERIALIZED (
		SELECT s.conversation_id, c.latest_at FROM conversation_state s JOIN conversations c ON c.id = s.conversation_id
		WHERE s.place = ?1 ORDER BY c.latest_at DESC, s.conversation_id ASC LIMIT ?2 OFFSET ?3
	), shown AS (SELECT page.conversation_id, page.latest_at, (${latestLiveSql("page.conversation_id")}) AS latest_email_id FROM page)
	SELECT ${CONVERSATION_ROW_COLUMNS}, page.latest_at FROM shown page ${ROW_JOINS}
	ORDER BY page.latest_at DESC, page.conversation_id ASC`;

/** The mail we wrote of one kind (Sent, Outbox), a campaign's copies tagged with it. Sent leaves out what is in Junk or Trash. */
export const ownMailRows = (kind: typeof Folders.SENT | typeof Folders.OUTBOX) => `
	SELECT f.conversation_id, f.latest_at, f.latest_email_id,
		CASE WHEN d.idempotency_key GLOB 'bulk:*:*'
			THEN substr(d.idempotency_key, 6, instr(substr(d.idempotency_key, 6), ':') - 1) END AS bulk_job_id
	FROM conversation_folders f
	LEFT JOIN outbound_deliveries d ON d.email_id = f.latest_email_id AND d.kind = 'bulk'
	WHERE f.folder_id = '${kind}' AND NOT EXISTS (
		SELECT 1 FROM conversation_state away WHERE away.conversation_id = f.conversation_id AND away.place IN ('junk', 'trash'))`;

/** Sent or Outbox, a campaign as one row. */
export const ownMailPageSql = (kind: typeof Folders.SENT | typeof Folders.OUTBOX) => `WITH rows AS (${ownMailRows(kind)}), ranked AS (
		SELECT *, ROW_NUMBER() OVER (PARTITION BY bulk_job_id ORDER BY latest_at DESC, conversation_id) AS batch_rank
		FROM rows WHERE bulk_job_id IS NOT NULL
	), page AS MATERIALIZED (
		SELECT conversation_id, latest_at, latest_email_id, bulk_job_id FROM rows WHERE bulk_job_id IS NULL
		UNION ALL
		SELECT conversation_id, latest_at, latest_email_id, bulk_job_id FROM ranked WHERE batch_rank = 1
		ORDER BY latest_at DESC, conversation_id LIMIT ?1 OFFSET ?2
	)
	SELECT ${CONVERSATION_ROW_COLUMNS}, page.bulk_job_id, page.latest_at FROM page ${ROW_JOINS}
	ORDER BY page.latest_at DESC, page.conversation_id`;

/** Drafts, one row per conversation (its newest draft), never a teammate's own. */
export const draftPageSql = (notAnothers: string) => `WITH drafts AS (
		SELECT e.id, COALESCE(e.thread_id, e.id) AS conversation_id, e.date FROM emails e
		WHERE e.folder_id = '${Folders.DRAFT}' AND NOT ${notAnothers}
	), page AS MATERIALIZED (
		SELECT conversation_id, MAX(date) AS latest_at,
			(SELECT newest.id FROM drafts newest WHERE newest.conversation_id = drafts.conversation_id ORDER BY newest.date DESC, newest.id DESC LIMIT 1) AS latest_email_id
		FROM drafts GROUP BY conversation_id ORDER BY latest_at DESC, conversation_id LIMIT ?1 OFFSET ?2
	)
	SELECT ${CONVERSATION_ROW_COLUMNS}, page.latest_at FROM page ${ROW_JOINS} ORDER BY page.latest_at DESC, page.conversation_id`;

/**
 * One keyset page of Waiting on Them: conversations in the Inbox whose next move is theirs, by our newest message;
 * newest first, `?2` admits rows at `?1` after conversation `?3`.
 */
export const WAITING_PAGE_SQL = `WITH page AS MATERIALIZED (
		SELECT s.conversation_id, ours.date AS latest_at, ours.id AS latest_email_id
		FROM conversation_state s JOIN emails ours ON ours.id = (${latestCountingSql("s.conversation_id")})
		WHERE s.place = 'inbox' AND s.owed = 'them'
			AND (?1 IS NULL OR ours.date < ?1 OR (?2 = 1 AND ours.date = ?1 AND s.conversation_id > ?3))
		ORDER BY ours.date DESC, s.conversation_id ASC LIMIT ?4
	)
	SELECT ${CONVERSATION_ROW_COLUMNS}, page.latest_at,
		substr(COALESCE(e.body, ''), 1, 2000) AS follow_up_opening,
		(SELECT related.sender_name FROM emails related
			WHERE ${followUpContactMatchesSql("related.sender", "e.recipient")} AND related.sender_name IS NOT NULL
				AND trim(related.sender_name) <> '' AND related.folder_id = '${Folders.INBOX}'
			ORDER BY related.date DESC LIMIT 1) AS follow_up_contact
	FROM page ${ROW_JOINS} ORDER BY page.latest_at DESC, page.conversation_id ASC`;

/** One keyset page of Later: soonest first; `?2` admits rows at `?1` after conversation `?3`. Who put it away comes from the log. */
export const LATER_PAGE_SQL = `SELECT s.conversation_id, s.later_until, s.owed, s.read, s.seq AS state_seq, e.id AS latest_email_id, e.folder_id, e.subject, e.sender, e.sender_name, e.date,
		${snippetSourceSql("e")} AS snippet,
		(SELECT ev.actor_id FROM conversation_events ev WHERE ev.conversation_id = s.conversation_id AND ev.kind IN ('later', 'migrate')
			ORDER BY ev.seq DESC LIMIT 1) AS set_by,
		(SELECT ev.at FROM conversation_events ev WHERE ev.conversation_id = s.conversation_id AND ev.kind IN ('later', 'migrate')
			ORDER BY ev.seq DESC LIMIT 1) AS set_at
	FROM conversation_state s JOIN emails e ON e.id = (${latestLiveSql("s.conversation_id")})
	WHERE s.place = 'later' AND (s.later_until > ?1 OR (?2 = 1 AND s.later_until = ?1 AND s.conversation_id > ?3))
	ORDER BY s.later_until ASC, s.conversation_id ASC LIMIT ?4`;

export function laterItem(mailboxId: string, row: Record<string, SqlStorageValue>): LaterItem {
	return {
		mailboxId,
		conversationId: String(row.conversation_id),
		latestEmailId: String(row.latest_email_id),
		subject: (row.subject as string | null) ?? null,
		sender: (row.sender as string | null) ?? null,
		senderName: (row.sender_name as string | null) ?? null,
		snippet: htmlToSnippet(String(row.snippet ?? ""), SNIPPET_LENGTH),
		date: (row.date as string | null) ?? null,
		kind: String(row.folder_id),
		until: String(row.later_until),
		owed: row.owed as Owed,
		read: row.read === 1,
		stateSeq: Number(row.state_seq),
		setBy: (row.set_by as string | null) ?? null,
		setAt: (row.set_at as string | null) ?? null,
	};
}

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

/** The count a place's list holds. */
export const PLACE_COUNT_SQL = "SELECT COUNT(*) AS total FROM conversation_state WHERE place = ?1";

/**
 * Shape list rows: booleans, snippet, sender trust and the follow-up's correspondent on Waiting on Them. The Inbox dates
 * a row by the conversation's newest activity (`activity`); other lists by the message they show.
 */
export function conversationRows(rows: Record<string, SqlStorageValue>[], activity = false): ConversationListRow[] {
	return rows.map(({ raw_headers, follow_up_opening, follow_up_contact, state_seq, place, ...row }: any) => ({
		...row,
		...(activity && row.latest_at ? { date: row.latest_at } : {}),
		...(follow_up_opening !== undefined ? describeFollowUp(row.recipient ?? "", follow_up_opening, follow_up_contact) : {}),
		...(row.ai_label === "needs_reply" && isMachineMail({
			sender: row.sender ?? "", senderName: row.sender_name ?? undefined, subject: row.subject ?? "", rawHeaders: raw_headers,
		}) ? { ai_label: null } : {}),
		place: place as Place | null,
		state_seq: state_seq === null || state_seq === undefined ? null : Number(state_seq),
		sender_trust: listSenderTrust({ ...row, place }, raw_headers),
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
