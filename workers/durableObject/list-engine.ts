import type { ConversationListRow } from "../../shared/conversation.ts";
import { ascending, type ListName, membershipOf, RANK } from "../../shared/lists.ts";
import { Folders } from "../../shared/folders.ts";
import { followUpContactMatchesSql } from "../lib/ai/follow-up.ts";
import { draftOfAnotherSql } from "./draft-ownership.ts";
import { pitchingAddresses, senderHistory, type SenderHistory } from "./membership.ts";
import { identityHashes, identityHash, messageIdentitySql } from "../../shared/message-identity.ts";
import { conversationRows, CONVERSATION_ROW_COLUMNS, ownMailRows, ROW_JOINS } from "./lists.ts";

/**
 * The one list engine, inside a mailbox. A list is a spec (shared/lists.ts): the places and Inbox sections read the
 * stored membership (conversation_lists) in its order; Sent, Sending and Drafts read the mail we wrote. Every page is a
 * keyset page after a position, so a change between pages never repeats or skips a row; the worker merges mailboxes.
 */

/** Where a page starts in this mailbox: after the row at (`rank`, `at`); rows tied there follow `ties`. */
export type After = { rank: number; at: string; ties: "all" | "after" | "none"; conversationId: string };

/**
 * What a list read across several mailboxes tells each one: `across`, the list spans other mailboxes too (each row and
 * the list's every message then carry their identity, shared/message-identity.ts, so the merge shows a message that
 * reached several mailboxes once); and the senders whom the person's mailboxes, taken together, judge differently from
 * this one: `known` (new here, known in another: they read as any person, Needs You when owed, else Everything Else) and
 * `pitching` (a first-time cold sender across the mailboxes, though nothing here was a pitch: they read as New Senders).
 */
export type Across = { across?: boolean; known?: string[]; pitching?: string[] };

export type ListRequest =
	| ({ kind: "rows"; list: ListName; after: After | null; limit: number; group?: string; viewer?: string | null } & Across)
	| ({ kind: "copies"; list: ListName; identities: string[] } & Across)
	| ({ kind: "groups"; after: { at: string; key: string } | null; limit: number } & Across)
	| ({ kind: "group-totals"; keys: string[] } & Across)
	| { kind: "pitching" }
	| { kind: "sender-history"; addresses: string[] };

/** A row; `identity` names its message across mailboxes (set when the list spans several). */
export type ListRow = ConversationListRow & { rank: number; latest_at: string; identity?: string };
/** One sender's line in Everything Else, as this mailbox holds it; `shared` holds its messages' identity digests, each with its unread flag. */
export type GroupLine = {
	key: string; at: string; count: number; unread: number; name: string; address: string; subject: string | null; shared?: { key: string; unread: boolean }[];
};
/** A message of a list held here: its identity and the conversation it is in. */
export type HeldCopy = { identity: string; conversationId: string };
export type ListAnswer =
	| { kind: "rows"; rows: ListRow[]; total: number; identities: string[] }
	| { kind: "copies"; copies: HeldCopy[] }
	| { kind: "groups"; groups: GroupLine[] }
	| { kind: "group-totals"; groups: GroupLine[] }
	| { kind: "pitching"; addresses: string[] }
	| { kind: "sender-history"; senders: SenderHistory[] };

const MAX_PAGE = 100;
/** The lists a sender judged across the person's mailboxes moves between. */
const JUDGED_LISTS = new Set<ListName>(["needs-you", "new-senders", "everything-else"]);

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
 * Every listed conversation as (conversation_id, list, rank, latest_at, latest_email_id, group_key, address, read). When
 * the person's mailboxes judge a sender differently from this one (`judged`: ?10 the senders known elsewhere, ?11 the
 * ones pitching elsewhere), the list here follows the judgement: a new sender known elsewhere reads as any person does
 * (Needs You when owed, else Everything Else), and a person who pitched elsewhere reads as New Senders.
 */
function members(judged: boolean) {
	const columns = "l.sort_at AS latest_at, l.email_id AS latest_email_id, l.group_key, l.group_name, l.address, ks.read";
	const from = "FROM conversation_lists l JOIN conversation_state ks ON ks.conversation_id = l.conversation_id";
	if (!judged) return `SELECT l.conversation_id, l.list, l.rank, ${columns} ${from}`;
	const known = "l.list = 'new-senders' AND l.address IN (SELECT value FROM json_each(?10))";
	const pitching = `l.person = 1 AND (l.list = 'everything-else' OR (l.list = 'needs-you' AND l.rank = ${RANK.person}))
		AND l.address IN (SELECT value FROM json_each(?11))`;
	return `SELECT l.conversation_id,
			CASE WHEN ${known} THEN CASE WHEN ks.owed = 'us' THEN 'needs-you' ELSE 'everything-else' END
				WHEN ${pitching} THEN 'new-senders' ELSE l.list END AS list,
			CASE WHEN ${known} THEN CASE WHEN ks.owed = 'us' THEN ${RANK.person} ELSE 0 END WHEN ${pitching} THEN 0 ELSE l.rank END AS rank,
			${columns}
		${from} WHERE l.list IN (?1, 'new-senders', 'needs-you', 'everything-else')`;
}

/** A list's rows (`m`) and what its page, count and every message's identity read; `identities` is set for the lists stored as membership. */
function pageOf(list: ListName, group: boolean, judged: boolean): { page: string; count: string; identities?: string; copies?: string } {
	const membership = membershipOf(list);
	if (membership) {
		const rows = `SELECT * FROM (${members(judged)}) m WHERE m.list = ?1${group ? " AND m.group_key = ?7" : ""}`;
		const held = `FROM (${rows}) m JOIN emails e ON e.id = m.latest_email_id`;
		return {
			page: `${rows} AND ${afterSql(list, "m.rank", "m.latest_at", "m.conversation_id")}
				ORDER BY ${order(list, "m.rank", "m.latest_at", "m.conversation_id")} LIMIT ?6`,
			count: `SELECT COUNT(*) AS total FROM (${rows})`,
			identities: `SELECT ${messageIdentitySql("e")} AS identity ${held}`,
			copies: `SELECT * FROM (SELECT ${messageIdentitySql("e")} AS identity, m.conversation_id AS conversationId ${held})
				WHERE identity IN (SELECT value FROM json_each(?12))`,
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

type ListRead = Extract<ListRequest, { kind: "rows" | "copies" }>;

/** The parameters every list query binds by position: ?1 the list … ?6 the limit, ?7 the group, ?8 the viewer, ?10 and ?11 the judged senders, ?12 identities. */
function bindingsOf(request: ListRead) {
	const rows = request.kind === "rows" ? request : null;
	const after = rows?.after;
	return [
		request.list, after?.rank ?? null, after?.at ?? null, after?.ties ?? "none", after?.conversationId ?? "", Math.min(Math.max(rows?.limit ?? 1, 1), MAX_PAGE),
		rows?.group ?? null, rows?.viewer ?? null, null, JSON.stringify(request.known ?? []), JSON.stringify(request.pitching ?? []),
		JSON.stringify(request.kind === "copies" ? request.identities : []),
	] satisfies SqlStorageValue[];
}

const isJudged = (request: ListRead) => JUDGED_LISTS.has(request.list) && Boolean(request.known?.length || request.pitching?.length);

function readRows(sql: SqlStorage, request: Extract<ListRequest, { kind: "rows" }>): Extract<ListAnswer, { kind: "rows" }> {
	const { list, group } = request;
	const { page, count, identities } = pageOf(list, Boolean(group), isJudged(request));
	const across = Boolean(request.across && identities);
	const ownMail = list === "sent" || list === "sending";
	const bindings = bindingsOf(request);
	const query = `WITH page AS MATERIALIZED (${page})
		SELECT ${CONVERSATION_ROW_COLUMNS}, page.rank, page.latest_at${ownMail ? ", page.bulk_job_id" : ""}${list === "waiting" ? FOLLOW_UP_COLUMNS : ""}
			${across ? `, ${messageIdentitySql("e")} AS identity` : ""}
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
		identities: across ? identityHashes(sql.exec<{ identity: string }>(identities!, ...used(identities!, bindings)).toArray().map((row) => row.identity)) : [],
	};
}

/** The conversations of a list here that hold any of `identities`. */
function readCopies(sql: SqlStorage, request: Extract<ListRequest, { kind: "copies" }>): HeldCopy[] {
	const { copies } = pageOf(request.list, false, isJudged(request));
	if (!copies || !request.identities.length) return [];
	return sql.exec<HeldCopy>(copies, ...used(copies, bindingsOf(request))).toArray().map((row) => ({ identity: String(row.identity), conversationId: String(row.conversationId) }));
}

/** A query binds the parameters up to the highest it names. */
function used(query: string, bindings: SqlStorageValue[]) {
	const highest = Math.max(0, ...[...query.matchAll(/\?(\d+)/g)].map((match) => Number(match[1])));
	return bindings.slice(0, highest);
}

/**
 * Everything Else's sender lines: each with its count, unread conversations, its newest conversation's name and subject,
 * and, read across mailboxes, each message's identity with whether its conversation is unread.
 */
const GROUPS_SQL = (judged: boolean, identities: boolean, where: string) => `WITH members AS MATERIALIZED (
		SELECT m.*${identities ? `, ${messageIdentitySql("e")} AS identity` : ""}
		FROM (${members(judged)}) m${identities ? " JOIN emails e ON e.id = m.latest_email_id" : ""} WHERE m.list = ?1
	), groups AS (
		SELECT m.group_key AS key, MAX(m.latest_at) AS at, COUNT(*) AS count, SUM(m.read = 0) AS unread
			${identities ? ", json_group_array(json_array(m.identity, m.read = 0)) AS shared" : ""}
		FROM members m GROUP BY m.group_key
	)
	SELECT g.*, newest.group_name AS name, newest.address, e.subject
	FROM groups g
	JOIN members newest ON newest.conversation_id = (SELECT n.conversation_id FROM members n
		WHERE n.group_key = g.key ORDER BY n.latest_at DESC, n.conversation_id LIMIT 1)
	LEFT JOIN emails e ON e.id = newest.latest_email_id
	WHERE ${where}`;

/** Answer a mailbox's list requests in one read. The caller settles the mailbox first. */
export function readLists(sql: SqlStorage, requests: ListRequest[]): ListAnswer[] {
	return requests.map((request): ListAnswer => {
		if (request.kind === "rows") return readRows(sql, request);
		if (request.kind === "copies") return { kind: "copies", copies: readCopies(sql, request) };
		if (request.kind === "pitching") return { kind: "pitching", addresses: pitchingAddresses(sql) };
		if (request.kind === "sender-history") return { kind: "sender-history", senders: senderHistory(sql, request.addresses) };
		const judged = Boolean(request.known?.length || request.pitching?.length);
		const judgement = [JSON.stringify(request.known ?? []), JSON.stringify(request.pitching ?? [])];
		if (request.kind === "groups") {
			// ?2 and ?3 the cursor, ?6 the limit.
			const query = `${GROUPS_SQL(judged, false, "(?2 IS NULL OR g.at < ?2 OR (g.at = ?2 AND g.key > ?3))")} ORDER BY g.at DESC, g.key ASC LIMIT ?6`;
			const groups = sql.exec<GroupRow>(query, ...used(query, [
				"everything-else", request.after?.at ?? null, request.after?.key ?? "", null, null, Math.min(Math.max(request.limit, 1), MAX_PAGE), null, null, null, ...judgement,
			])).toArray();
			return { kind: "groups", groups: groups.map(groupLine) };
		}
		const across = Boolean(request.across);
		const query = GROUPS_SQL(judged, across, "g.key IN (SELECT value FROM json_each(?12))");
		const groups = sql.exec<GroupRow>(query, ...used(query, ["everything-else", null, null, null, null, null, null, null, null, ...judgement, JSON.stringify(request.keys)])).toArray();
		return { kind: "group-totals", groups: groups.map(groupLine) };
	});
}

type GroupRow = Omit<GroupLine, "shared"> & { shared?: string | null };
const groupLine = (row: GroupRow): GroupLine => {
	// One digest per message here, unread while any of its conversations here is.
	const byKey = new Map<string, boolean>();
	for (const [identity, unread] of JSON.parse(row.shared ?? "[]") as [string, number][]) {
		const key = identityHash(identity);
		byKey.set(key, byKey.get(key) === true || unread === 1);
	}
	return {
		key: String(row.key), at: String(row.at), count: Number(row.count), unread: Number(row.unread ?? 0),
		name: String(row.name), address: String(row.address), subject: row.subject ?? null,
		...(byKey.size ? { shared: [...byKey].map(([key, unread]) => ({ key, unread })) } : {}),
	};
};
