import type { ConversationListRow } from "../../shared/conversation.ts";
import { ascending, type ListName, membershipOf, RANK } from "../../shared/lists.ts";
import { Folders } from "../../shared/folders.ts";
import { followUpContactMatchesSql } from "../lib/ai/follow-up.ts";
import { draftOfAnotherSql } from "./draft-ownership.ts";
import { newSenderAddresses, senderHistory, type SenderHistory } from "./membership.ts";
import { conversationRows, CONVERSATION_ROW_COLUMNS, ownMailRows, ROW_JOINS } from "./lists.ts";

/**
 * The one list engine, inside a mailbox. A list is a spec (shared/lists.ts): the places and Inbox sections read the
 * stored membership (conversation_lists) in its order; Sent, Sending and Drafts read the mail we wrote. Every page is a
 * keyset page after a position, so a change between pages never repeats or skips a row; the worker merges mailboxes.
 */

/** Where a page starts in this mailbox: after the row at (`rank`, `at`); rows tied there follow `ties`. */
export type After = { rank: number; at: string; ties: "all" | "after" | "none"; conversationId: string };

/**
 * What a list read across several mailboxes tells each one: `others`, the list's other mailboxes (a message addressed to
 * one of them too is a copy the merge shows once), and `known`, the senders new here whom another of the person's
 * mailboxes already knows (they read as any person: Needs You when owed, else Everything Else).
 */
export type Across = { others?: string[]; known?: string[] };

export type ListRequest =
	| ({ kind: "rows"; list: ListName; after: After | null; limit: number; group?: string; viewer?: string | null } & Across)
	| ({ kind: "groups"; after: { at: string; key: string } | null; limit: number } & Across)
	| ({ kind: "group-totals"; keys: string[] } & Across)
	| { kind: "new-senders" }
	| { kind: "sender-history"; addresses: string[] };

/** A row; `message_key` (its message's Message-ID and section) is set when the message was also addressed to another of the list's mailboxes. */
export type ListRow = ConversationListRow & { rank: number; latest_at: string; message_key?: string | null };
/** One sender's line in Everything Else, as this mailbox holds it; `shared` holds its copies, each by key with its unread flag. */
export type GroupLine = {
	key: string; at: string; count: number; unread: number; name: string; address: string; subject: string | null; shared?: { key: string; unread: boolean }[];
};
export type ListAnswer =
	| { kind: "rows"; rows: ListRow[]; total: number; shared: string[] }
	| { kind: "groups"; groups: GroupLine[] }
	| { kind: "group-totals"; groups: GroupLine[] }
	| { kind: "new-senders"; addresses: string[] }
	| { kind: "sender-history"; senders: SenderHistory[] };

const MAX_PAGE = 100;
/** The lists a new sender known in another mailbox moves between. */
const KNOWN_LISTS = new Set<ListName>(["needs-you", "new-senders", "everything-else"]);

/** The keyset condition on a page's (rank, at, conversation) columns. */
function afterSql(list: ListName, rank: string, at: string, id: string) {
	const later = ascending(list) ? ">" : "<";
	return `(?2 IS NULL OR ${rank} > ?2 OR (${rank} = ?2 AND (${at} ${later} ?3
		OR (${at} = ?3 AND (?4 = 'all' OR (?4 = 'after' AND ${id} > ?5))))))`;
}

const order = (list: ListName, rank: string, at: string, id: string) => `${rank} ASC, ${at} ${ascending(list) ? "ASC" : "DESC"}, ${id} ASC`;

/** Waiting on Them's row also carries what the follow-up builds on: our opening and the name of the person we wrote to. */
const FOLLOW_UP_COLUMNS = `, substr(COALESCE(e.body, ''), 1, 2000) AS follow_up_opening,
	(SELECT related.sender_name FROM emails related
		WHERE ${followUpContactMatchesSql("related.sender", "e.recipient")} AND related.sender_name IS NOT NULL
			AND trim(related.sender_name) <> '' AND related.folder_id = '${Folders.INBOX}'
		ORDER BY related.date DESC LIMIT 1) AS follow_up_contact`;

/**
 * Every listed conversation as (conversation_id, list, rank, latest_at, latest_email_id, group_key). With `known` (?10
 * names the senders another mailbox knows) a new sender here reads as any person does: Needs You when owed, else
 * Everything Else.
 */
function members(known: boolean) {
	if (!known) return "SELECT l.conversation_id, l.list, l.rank, l.sort_at AS latest_at, l.email_id AS latest_email_id, l.group_key FROM conversation_lists l";
	const knownHere = "l.list = 'new-senders' AND l.address IN (SELECT value FROM json_each(?10))";
	return `SELECT l.conversation_id,
			CASE WHEN ${knownHere} THEN CASE WHEN ks.owed = 'us' THEN 'needs-you' ELSE 'everything-else' END ELSE l.list END AS list,
			CASE WHEN ${knownHere} AND ks.owed = 'us' THEN ${RANK.person} ELSE l.rank END AS rank,
			l.sort_at AS latest_at, l.email_id AS latest_email_id, l.group_key
		FROM conversation_lists l JOIN conversation_state ks ON ks.conversation_id = l.conversation_id WHERE l.list IN (?1, 'new-senders')`;
}

/**
 * The message `e` was also addressed (To or Cc) to one of the list's other mailboxes (?9): a copy, shown once with its
 * twins in the same section. Each mailbox stamps its own arrival, so copies sit milliseconds apart: the key is the
 * Message-ID and the rank, and in Later the time the person chose.
 */
const copyKey = (e: string, rank: string, later: string | null) => `${e}.message_id || char(10) || ${rank}${later ? ` || char(10) || ${later}` : ""}`;
const copySql = (e: string) => `${e}.message_id IS NOT NULL AND EXISTS (SELECT 1 FROM json_each(?9) other
	WHERE instr(' ' || lower(replace(replace(replace(replace(replace(COALESCE(${e}.recipient, '') || ' ' || COALESCE(${e}.cc, ''),
		'<', ' '), '>', ' '), ',', ' '), ';', ' '), '"', ' ')) || ' ', ' ' || other.value || ' ') > 0)`;

/** The page CTE (conversation_id, rank, latest_at, latest_email_id) a list reads, its count and its copies' keys. */
function pageOf(list: ListName, group: boolean, known: boolean): { page: string; count: string; shared?: string } {
	const membership = membershipOf(list);
	if (membership) {
		const rows = `SELECT * FROM (${members(known)}) m WHERE m.list = ?1${group ? " AND m.group_key = ?7" : ""}`;
		return {
			page: `${rows} AND ${afterSql(list, "m.rank", "m.latest_at", "m.conversation_id")}
				ORDER BY ${order(list, "m.rank", "m.latest_at", "m.conversation_id")} LIMIT ?6`,
			count: `SELECT COUNT(*) AS total FROM (${rows})`,
			shared: `SELECT DISTINCT ${copyKey("e", "m.rank", list === "later" ? "m.latest_at" : null)} AS message_key FROM (${rows}) m JOIN emails e ON e.id = m.latest_email_id WHERE ${copySql("e")}`,
		};
	}
	if (list === "drafts") {
		const drafts = `WITH drafts AS (SELECT e.id, COALESCE(e.thread_id, e.id) AS conversation_id, e.date FROM emails e
			WHERE e.folder_id = '${Folders.DRAFT}' AND NOT ${draftOfAnotherSql("e", "?8")})`;
		const grouped = `SELECT conversation_id, 0 AS rank, MAX(date) AS latest_at,
				(SELECT newest.id FROM drafts newest WHERE newest.conversation_id = drafts.conversation_id ORDER BY newest.date DESC, newest.id DESC LIMIT 1) AS latest_email_id
			FROM drafts GROUP BY conversation_id`;
		return {
			page: `${drafts}, grouped AS (${grouped}) SELECT * FROM grouped g WHERE ${afterSql(list, "g.rank", "g.latest_at", "g.conversation_id")}
				ORDER BY ${order(list, "g.rank", "g.latest_at", "g.conversation_id")} LIMIT ?6`,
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
		page: `${folded} SELECT conversation_id, 0 AS rank, latest_at, latest_email_id, bulk_job_id FROM folded f
			WHERE ${afterSql(list, "0", "f.latest_at", "f.conversation_id")} ORDER BY f.latest_at DESC, f.conversation_id ASC LIMIT ?6`,
		count: `${folded} SELECT COUNT(*) AS total FROM folded`,
	};
}

function readRows(sql: SqlStorage, request: Extract<ListRequest, { kind: "rows" }>): Extract<ListAnswer, { kind: "rows" }> {
	const { list, after, group } = request;
	const limit = Math.min(Math.max(request.limit, 1), MAX_PAGE);
	const known = Boolean(request.known?.length) && KNOWN_LISTS.has(list);
	const { page, count, shared } = pageOf(list, Boolean(group), known);
	const copies = Boolean(request.others?.length && shared);
	const ownMail = list === "sent" || list === "sending";
	const bindings: SqlStorageValue[] = [
		list, after?.rank ?? null, after?.at ?? null, after?.ties ?? "none", after?.conversationId ?? "", limit, group ?? null, request.viewer ?? null,
		JSON.stringify(request.others ?? []), JSON.stringify(request.known ?? []),
	];
	const query = `WITH page AS MATERIALIZED (${page})
		SELECT ${CONVERSATION_ROW_COLUMNS}, page.rank, page.latest_at${ownMail ? ", page.bulk_job_id" : ""}${list === "waiting" ? FOLLOW_UP_COLUMNS : ""}
			${copies ? `, CASE WHEN ${copySql("e")} THEN ${copyKey("e", "page.rank", list === "later" ? "page.latest_at" : null)} END AS message_key` : ""}
		FROM page ${ROW_JOINS} ORDER BY ${order(list, "page.rank", "page.latest_at", "page.conversation_id")}`;
	const rows = sql.exec(query, ...used(query, bindings)).toArray();
	const total = Number(sql.exec<{ total: number }>(count, ...used(count, bindings)).one().total);
	return {
		kind: "rows",
		rows: conversationRows(rows).map((row: any) => ({
			...row, rank: Number(row.rank), latest_at: String(row.latest_at),
			// A critical notice from its genuine sender says so on its row.
			...(list === "needs-you" && Number(row.rank) === RANK.critical ? { urgent: true } : {}),
		})),
		total,
		shared: copies ? sql.exec<{ message_key: string }>(shared!, ...used(shared!, bindings)).toArray().map((row) => String(row.message_key)) : [],
	};
}

/** A query binds the parameters up to the highest it names (?1 the list … ?7 the group, ?8 the viewer, ?9 the other mailboxes, ?10 the known senders). */
function used(query: string, bindings: SqlStorageValue[]) {
	const highest = Math.max(0, ...[...query.matchAll(/\?(\d+)/g)].map((match) => Number(match[1])));
	return bindings.slice(0, highest);
}

/**
 * Everything Else's sender lines: each with its count, unread conversations, its newest conversation's name and subject,
 * and its copies (?3 the other mailboxes). ?4 names the senders new here whom another mailbox knows and who owe nothing.
 */
const GROUPS_SQL = (where: string) => `WITH members AS MATERIALIZED (
		SELECT l.conversation_id, l.group_key, l.group_name, l.address, l.sort_at, l.email_id, st.read,
			CASE WHEN ?3 <> '[]' AND ${copySql("e").replaceAll("?9", "?3")} THEN json_array(${copyKey("e", "l.rank", null)}, st.read = 0) END AS copy
		FROM conversation_lists l JOIN conversation_state st ON st.conversation_id = l.conversation_id JOIN emails e ON e.id = l.email_id
		WHERE l.list = 'everything-else' OR (l.list = 'new-senders' AND st.owed <> 'us' AND l.address IN (SELECT value FROM json_each(?4)))
	), groups AS (
		SELECT m.group_key AS key, MAX(m.sort_at) AS at, COUNT(*) AS count, SUM(m.read = 0) AS unread,
			json_group_array(json(m.copy)) FILTER (WHERE m.copy IS NOT NULL) AS shared
		FROM members m GROUP BY m.group_key
	)
	SELECT g.key, g.at, g.count, g.unread, g.shared, newest.group_name AS name, newest.address, e.subject
	FROM groups g
	JOIN members newest ON newest.conversation_id = (SELECT n.conversation_id FROM members n
		WHERE n.group_key = g.key ORDER BY n.sort_at DESC, n.conversation_id LIMIT 1)
	LEFT JOIN emails e ON e.id = newest.email_id
	WHERE ${where}`;

/** Answer a mailbox's list requests in one read. The caller settles the mailbox first. */
export function readLists(sql: SqlStorage, requests: ListRequest[]): ListAnswer[] {
	return requests.map((request): ListAnswer => {
		if (request.kind === "rows") return readRows(sql, request);
		if (request.kind === "new-senders") return { kind: "new-senders", addresses: newSenderAddresses(sql) };
		if (request.kind === "sender-history") return { kind: "sender-history", senders: senderHistory(sql, request.addresses) };
		const across = [JSON.stringify(request.others ?? []), JSON.stringify(request.known ?? [])];
		if (request.kind === "groups") {
			const groups = sql.exec<GroupRow>(
				`${GROUPS_SQL("(?1 IS NULL OR g.at < ?1 OR (g.at = ?1 AND g.key > ?2))")} ORDER BY g.at DESC, g.key ASC LIMIT ?5`,
				request.after?.at ?? null, request.after?.key ?? "", ...across, Math.min(Math.max(request.limit, 1), MAX_PAGE),
			).toArray();
			return { kind: "groups", groups: groups.map(groupLine) };
		}
		const groups = sql.exec<GroupRow>(`${GROUPS_SQL("g.key IN (SELECT value FROM json_each(?1))")}`, JSON.stringify(request.keys), null, ...across).toArray();
		return { kind: "group-totals", groups: groups.map(groupLine) };
	});
}

type GroupRow = Omit<GroupLine, "shared"> & { shared: string | null };
const groupLine = (row: GroupRow): GroupLine => {
	const shared = (JSON.parse(row.shared ?? "[]") as [string, number][]).map(([key, unread]) => ({ key, unread: unread === 1 }));
	return {
		key: String(row.key), at: String(row.at), count: Number(row.count), unread: Number(row.unread ?? 0),
		name: String(row.name), address: String(row.address), subject: row.subject ?? null, ...(shared.length ? { shared } : {}),
	};
};
