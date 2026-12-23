import type { ConversationListRow } from "../../shared/conversation.ts";
import { type ListName, membershipOf } from "../../shared/lists.ts";
import { Folders } from "../../shared/folders.ts";
import type { UnreadInbox } from "../../shared/mailbox-change-feed.ts";
import { draftOfAnotherSql } from "./draft-ownership.ts";
import { identityHash, identityHashes, messageIdentitySql } from "../../shared/message-identity.ts";
import { conversationRows, CONVERSATION_ROW_COLUMNS, ownMailRows, ROW_JOINS } from "./lists.ts";

/**
 * The one list engine, inside a mailbox. The Inbox, Done, Junk and Trash read the stored membership (conversation_lists)
 * newest first; Sent, Sending and Drafts read the mail we wrote. Every page is a keyset page after a position, so a
 * change between pages never repeats or skips a row; the worker merges mailboxes.
 */

/** Where a page starts in this mailbox: after the row at `at`; rows tied there follow `ties`. */
export type After = { at: string; ties: "all" | "after" | "none"; conversationId: string };

/**
 * `across`: the list spans other mailboxes too, so each row and the list's every message carry their identity
 * (shared/message-identity.ts) and the merge shows a message that reached several mailboxes once.
 */
export type ListRequest =
	| { kind: "rows"; list: ListName; after: After | null; limit: number; viewer?: string | null; across?: boolean }
	| { kind: "copies"; list: ListName; identities: string[] };

/** A row; `identity` names its message across mailboxes (set when the list spans several). */
export type ListRow = ConversationListRow & { latest_at: string; identity?: string };
/** A message held here: its identity, the conversation it is in, and whether that is read, as of which event. */
export type HeldCopy = { identity: string; conversationId: string; read: boolean; stateSeq: number | null };
export type ListAnswer =
	| { kind: "rows"; rows: ListRow[]; total: number; identities: string[] }
	| { kind: "copies"; copies: HeldCopy[] };

/** The keyset condition on a page's (at, conversation) columns. */
const afterSql = (at: string, id: string) => `(?2 IS NULL OR ${at} < ?2 OR (${at} = ?2 AND (?3 = 'all' OR (?3 = 'after' AND ${id} > ?4))))`;

/** A list's rows and what its page and count read; `held` joins the message each row shows, for the lists stored as membership. */
function pageOf(list: ListName): { page: string; count: string; held?: string } {
	if (membershipOf(list)) {
		return {
			page: `SELECT l.conversation_id, l.sort_at AS latest_at, l.email_id AS latest_email_id FROM conversation_lists l
				WHERE l.list = ?1 AND ${afterSql("l.sort_at", "l.conversation_id")} ORDER BY l.sort_at DESC, l.conversation_id ASC LIMIT ?5`,
			count: "SELECT COUNT(*) AS total FROM conversation_lists WHERE list = ?1",
			held: "FROM conversation_lists l JOIN emails e ON e.id = l.email_id WHERE l.list = ?1",
		};
	}
	if (list === "drafts") {
		const drafts = `WITH drafts AS (SELECT e.id, COALESCE(e.thread_id, e.id) AS conversation_id, e.date FROM emails e
			WHERE e.folder_id = '${Folders.DRAFT}' AND NOT ${draftOfAnotherSql("e", "?6")})`;
		const grouped = `SELECT conversation_id, MAX(date) AS latest_at,
				(SELECT newest.id FROM drafts newest WHERE newest.conversation_id = drafts.conversation_id ORDER BY newest.date DESC, newest.id DESC LIMIT 1) AS latest_email_id
			FROM drafts GROUP BY conversation_id`;
		return {
			page: `${drafts}, grouped AS (${grouped}) SELECT * FROM grouped g WHERE ${afterSql("g.latest_at", "g.conversation_id")}
				ORDER BY g.latest_at DESC, g.conversation_id ASC LIMIT ?5`,
			count: `${drafts} SELECT COUNT(DISTINCT conversation_id) AS total FROM drafts`,
		};
	}
	// Sent and Sending: a campaign is one row, its newest copy.
	const kind = list === "sent" ? Folders.SENT : Folders.OUTBOX;
	const folded = `WITH rows AS (${ownMailRows(kind)}), folded AS (
			SELECT conversation_id, latest_at, latest_email_id, bulk_job_id FROM rows WHERE bulk_job_id IS NULL
			UNION ALL SELECT conversation_id, latest_at, latest_email_id, bulk_job_id FROM (
				SELECT *, ROW_NUMBER() OVER (PARTITION BY bulk_job_id ORDER BY latest_at DESC, conversation_id) AS batch_rank
				FROM rows WHERE bulk_job_id IS NOT NULL) WHERE batch_rank = 1)`;
	return {
		page: `${folded} SELECT conversation_id, latest_at, latest_email_id, bulk_job_id FROM folded f
			WHERE ${afterSql("f.latest_at", "f.conversation_id")} ORDER BY f.latest_at DESC, f.conversation_id ASC LIMIT ?5`,
		count: `${folded} SELECT COUNT(*) AS total FROM folded`,
	};
}

function readRows(sql: SqlStorage, request: Extract<ListRequest, { kind: "rows" }>): Extract<ListAnswer, { kind: "rows" }> {
	const { list, after } = request;
	const { page, count, held } = pageOf(list);
	const across = Boolean(request.across && held);
	const ownMail = list === "sent" || list === "sending";
	const bindings = [
		list, after?.at ?? null, after?.ties ?? "none", after?.conversationId ?? "", request.limit, request.viewer ?? null,
	];
	const query = `WITH page AS MATERIALIZED (${page})
		SELECT ${CONVERSATION_ROW_COLUMNS}, page.latest_at${ownMail ? ", page.bulk_job_id" : ""}${across ? `, ${messageIdentitySql("e")} AS identity` : ""}
		FROM page ${ROW_JOINS} ORDER BY page.latest_at DESC, page.conversation_id ASC`;
	return {
		kind: "rows",
		rows: conversationRows(sql.exec(query, ...used(query, bindings)).toArray()) as ListRow[],
		total: Number(sql.exec<{ total: number }>(count, ...used(count, bindings)).one().total),
		identities: across ? identityHashes(sql.exec<{ identity: string }>(`SELECT ${messageIdentitySql("e")} AS identity ${held}`, list).toArray().map((row) => row.identity)) : [],
	};
}

/** The conversations of a list here that hold any of `identities`. */
function readCopies(sql: SqlStorage, { list, identities }: Extract<ListRequest, { kind: "copies" }>): HeldCopy[] {
	const { held } = pageOf(list);
	if (!held || !identities.length) return [];
	return heldCopies(sql, `SELECT ${messageIdentitySql("e")} AS identity, l.conversation_id AS conversationId ${held}`, list, JSON.stringify(identities));
}

/** The copies `source` (identity, conversationId; ?1 its own parameter) finds of the identities in ?2, with their conversations' read state. */
export const heldCopies = (sql: SqlStorage, source: string, parameter: string, identities: string): HeldCopy[] =>
	sql.exec<{ identity: string; conversationId: string; read: number; stateSeq: number | null }>(
		`SELECT DISTINCT found.identity, found.conversationId, COALESCE(st.read, 1) AS read, st.seq AS stateSeq FROM (${source}) found
			LEFT JOIN conversation_state st ON st.conversation_id = found.conversationId WHERE found.identity IN (SELECT value FROM json_each(?2))`,
		parameter, identities,
	).toArray().map((row) => ({ ...row, read: row.read === 1 }));

/** A query binds the parameters up to the highest it names. */
function used(query: string, bindings: SqlStorageValue[]) {
	const highest = Math.max(0, ...[...query.matchAll(/\?(\d+)/g)].map((match) => Number(match[1])));
	return bindings.slice(0, highest);
}

/** Answer a mailbox's list requests in one read. The caller settles the mailbox first. */
export const readLists = (sql: SqlStorage, requests: ListRequest[]): ListAnswer[] =>
	requests.map((request) => request.kind === "rows" ? readRows(sql, request) : { kind: "copies", copies: readCopies(sql, request) });

/** The Inbox's unread conversations here, each with its message's digest, as of the newest event: what the sidebar counts. */
export const unreadInbox = (sql: SqlStorage): Omit<UnreadInbox, "through"> => ({
	seq: sql.exec<{ seq: number }>("SELECT COALESCE(MAX(seq), 0) AS seq FROM conversation_events").one().seq,
	conversations: Object.fromEntries(sql.exec<{ conversationId: string; identity: string }>(
		`SELECT l.conversation_id AS conversationId, ${messageIdentitySql("e")} AS identity FROM conversation_lists l
			JOIN conversation_state st ON st.conversation_id = l.conversation_id JOIN emails e ON e.id = l.email_id
			WHERE l.list = 'inbox' AND st.read = 0`,
	).toArray().map((row) => [row.conversationId, identityHash(row.identity)])),
});
