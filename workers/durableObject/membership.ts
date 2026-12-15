import { type ListFacts, listOf, type Membership, FIRST_CONTACT_SPAN_MS } from "../../shared/lists.ts";
import type { Owed, Place } from "../../shared/conversation-state.ts";
import { latestLiveSql, liveMessageSql } from "./state.ts";

/**
 * Where each conversation is listed, stored: one conversation_lists row per conversation with a state, holding its list,
 * its position and the facts the list was decided from (shared/lists.ts listOf). apply() keeps it for every conversation
 * a command touches, and for the conversations of the same sender whose list follows from it (a first-time sender, one
 * notice per sender). Facts that change outside apply() queue the conversation for settling, which also lists it again.
 */

type FactRow = {
	id: string; place: Place; owed: Owed; later_until: string | null;
	live_id: string | null; latest_at: string | null; received_id: string | null; received_at: string | null;
	ours_id: string | null; ours_at: string | null; address: string; sender_name: string | null; company: string | null;
	person: number; critical: number; notice: number; we_wrote: number; outreach: number;
};

/** Every fact of `ids` that their lists are decided from, read in one pass. */
const FACTS_SQL = `SELECT s.conversation_id AS id, s.place, s.owed, s.later_until,
		COALESCE(live.id, c.latest_email_id) AS live_id, COALESCE(live.date, c.latest_at) AS latest_at,
		r.id AS received_id, r.date AS received_at, lower(trim(COALESCE(r.sender, ''))) AS address, r.sender_name,
		json_extract(r.classification, '$.company') AS company,
		COALESCE(CASE WHEN r.classification IS NOT NULL THEN json_extract(r.classification, '$.kind') = 'person' ELSE r.category = 'people' END, 0) AS person,
		COALESCE(json_extract(r.classification, '$.critical') = 1, 0) AS critical,
		COALESCE(json_extract(r.classification, '$.notice') IN ('urgent', 'action'), 0) AS notice,
		ours.id AS ours_id, ours.date AS ours_at, ours.id IS NOT NULL AS we_wrote,
		EXISTS (SELECT 1 FROM emails o WHERE COALESCE(o.thread_id, o.id) = +s.conversation_id AND o.folder_id = 'inbox'
			AND json_extract(o.classification, '$.outreach') = 1) AS outreach
	FROM json_each(?1) ids
	JOIN conversation_state s ON s.conversation_id = ids.value
	LEFT JOIN conversations c ON c.id = s.conversation_id
	LEFT JOIN emails live ON live.id = (${latestLiveSql("s.conversation_id")})
	LEFT JOIN emails r ON r.id = (SELECT x.id FROM emails x WHERE COALESCE(x.thread_id, x.id) = +s.conversation_id AND x.folder_id = 'inbox'
		ORDER BY x.date DESC, x.id DESC LIMIT 1)
	LEFT JOIN emails ours ON ours.id = (SELECT o.id FROM emails o WHERE COALESCE(o.thread_id, o.id) = +s.conversation_id
		AND o.folder_id <> 'inbox' AND ${liveMessageSql("o")} ORDER BY o.date DESC, o.id DESC LIMIT 1)`;

/** A sender's conversations whose list depends on the sender: in the Inbox, not waiting on them. */
const SENDER_ROWS = `FROM conversation_lists l JOIN conversation_state s ON s.conversation_id = l.conversation_id
	WHERE l.address = ?1 AND s.place = 'inbox' AND s.owed <> 'them'`;

type SenderFacts = { newSender: boolean; newestNotice: string | null };

/**
 * What this mailbox knows of a sender: whether we wrote to them or decided on them, when they wrote to us here, whether
 * their conversations here are listed (a person's, in the Inbox, not waiting on them) and whether they are New Senders here.
 */
export type SenderHistory = {
	address: string; wrote: boolean; decided: boolean; firstAt: string | null; lastAt: string | null; listed: boolean; newHere: boolean;
};

const HISTORY_SQL = `SELECT
	EXISTS (SELECT 1 FROM recipient_interactions WHERE address = ?1 AND direction = 'sent')
		OR EXISTS (SELECT 1 ${SENDER_ROWS} AND l.person = 1 AND l.we_wrote = 1) AS wrote,
	EXISTS (SELECT 1 ${SENDER_ROWS} AND l.person = 1 AND l.outreach = 1) AS outreach,
	(SELECT MAX(l.received_at) ${SENDER_ROWS} AND l.person = 1) AS last_at,
	(SELECT MIN(p.date) FROM emails p LEFT JOIN conversation_state away ON away.conversation_id = COALESCE(p.thread_id, p.id)
		WHERE lower(trim(p.sender)) = ?1 AND p.folder_id = 'inbox' AND COALESCE(away.place, '') NOT IN ('junk', 'trash')) AS first_at,
	EXISTS (SELECT 1 FROM sender_decisions d WHERE d.address = ?1) AS decided,
	(SELECT l.conversation_id ${SENDER_ROWS} AND (l.notice = 1 OR l.critical = 1)
		ORDER BY l.received_at DESC, l.conversation_id ASC LIMIT 1) AS notice,
	EXISTS (SELECT 1 FROM conversation_lists l WHERE l.address = ?1 AND l.list = 'new-senders') AS new_here`;
type HistoryRow = { wrote: number; outreach: number; last_at: string | null; first_at: string | null; decided: number; notice: string | null; new_here: number };

/** A first-time cold sender: never written to, no Allow or Block, selling, every message within a week of the first. */
const isNewSender = (history: { wrote: boolean; decided: boolean; firstAt: string | null; lastAt: string | null }, outreach: boolean) => {
	const span = history.firstAt && history.lastAt ? Date.parse(history.lastAt) - Date.parse(history.firstAt) : Infinity;
	return !history.wrote && !history.decided && outreach && span <= FIRST_CONTACT_SPAN_MS;
};

function senderFacts(sql: SqlStorage, address: string): SenderFacts {
	if (!address) return { newSender: false, newestNotice: null };
	const row = sql.exec<HistoryRow>(HISTORY_SQL, address).one();
	return {
		newSender: isNewSender({ wrote: row.wrote === 1, decided: row.decided === 1, firstAt: row.first_at, lastAt: row.last_at }, row.outreach === 1),
		newestNotice: row.notice,
	};
}

/** The senders who pitched here: a person's conversation in the Inbox, not waiting on them, holds a pitch. */
export const pitchingAddresses = (sql: SqlStorage) =>
	sql.exec<{ address: string }>(`SELECT DISTINCT l.address FROM conversation_lists l JOIN conversation_state s ON s.conversation_id = l.conversation_id
		WHERE s.place = 'inbox' AND s.owed <> 'them' AND l.person = 1 AND l.outreach = 1 AND l.address <> ''`).toArray().map((row) => row.address);

export function senderHistory(sql: SqlStorage, addresses: string[]): SenderHistory[] {
	return addresses.map((address) => {
		const row = sql.exec<HistoryRow>(HISTORY_SQL, address).one();
		return {
			address, wrote: row.wrote === 1, decided: row.decided === 1, firstAt: row.first_at, lastAt: row.last_at,
			listed: row.last_at !== null, newHere: row.new_here === 1,
		};
	});
}

/**
 * Whether each sender who pitched in one of the person's mailboxes is new, judged across all of them (`histories`, every
 * mailbox's history of those senders): new when none of them wrote to the sender or decided on them and the sender's
 * mail across them spans a week at most. Returned are the senders the judgement moves somewhere: `known`, new in some
 * mailbox but not across; `pitching`, new across but listed as not new in some mailbox (nothing there was a pitch).
 */
export function judgeSenders(histories: SenderHistory[]): { known: string[]; pitching: string[] } {
	const merged = new Map<string, SenderHistory>();
	for (const history of histories) {
		const seen = merged.get(history.address);
		merged.set(history.address, !seen ? history : {
			address: history.address, wrote: seen.wrote || history.wrote, decided: seen.decided || history.decided,
			firstAt: [seen.firstAt, history.firstAt].filter(Boolean).sort()[0] ?? null,
			lastAt: [seen.lastAt, history.lastAt].filter(Boolean).sort().at(-1) ?? null,
			listed: seen.listed || history.listed, newHere: seen.newHere || history.newHere,
		});
	}
	const listedNotNew = new Set(histories.filter((history) => history.listed && !history.newHere).map((history) => history.address));
	const known: string[] = [];
	const pitching: string[] = [];
	for (const history of merged.values()) {
		const isNew = isNewSender(history, true);
		if (!isNew && history.newHere) known.push(history.address);
		if (isNew && listedNotNew.has(history.address)) pitching.push(history.address);
	}
	return { known, pitching };
}

const UPSERT_FACTS = `INSERT INTO conversation_lists (conversation_id, list, rank, sort_at, email_id, live_id, latest_at, received_id, received_at,
		ours_id, ours_at, address, group_key, group_name, person, critical, notice, we_wrote, outreach)
	VALUES (?1, 'everything-else', 0, '', ?2, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)
	ON CONFLICT(conversation_id) DO UPDATE SET live_id = excluded.live_id, latest_at = excluded.latest_at, received_id = excluded.received_id,
		received_at = excluded.received_at, ours_id = excluded.ours_id, ours_at = excluded.ours_at, address = excluded.address,
		group_key = excluded.group_key, group_name = excluded.group_name, person = excluded.person, critical = excluded.critical,
		notice = excluded.notice, we_wrote = excluded.we_wrote, outreach = excluded.outreach`;

type StoredFacts = Omit<FactRow, "sender_name" | "company"> & { list: Membership };

/** The row a conversation shows in its list: the message that answers "what is this", by list. */
const shownEmail = (list: Membership, row: StoredFacts) =>
	list === "waiting" ? row.ours_id ?? row.live_id
		: list === "needs-you" || list === "new-senders" || list === "everything-else" ? row.received_id ?? row.live_id
			: row.live_id;

/**
 * List `conversationIds` again from their facts as they are now (`now` decides which notices are still current), and
 * the conversations of the same senders whose lists depend on them.
 */
export function placeInLists(sql: SqlStorage, conversationIds: string[], now: string) {
	if (!conversationIds.length || !listsBuilt(sql)) return;
	const ids = JSON.stringify([...new Set(conversationIds)]);
	const addresses = new Set(sql.exec<{ address: string }>(
		"SELECT DISTINCT address FROM conversation_lists WHERE conversation_id IN (SELECT value FROM json_each(?1))", ids,
	).toArray().map((row) => row.address));
	for (const row of sql.exec<FactRow>(FACTS_SQL, ids).toArray()) {
		addresses.add(row.address);
		// A person's line is theirs; a notification's line is its company, else its sender's name, else its address.
		const name = (row.person ? row.sender_name : row.company || row.sender_name)?.trim() || row.address;
		const key = row.person ? row.address : name.toLowerCase();
		sql.exec(UPSERT_FACTS, row.id, row.live_id ?? "", row.latest_at ?? "", row.received_id, row.received_at, row.ours_id, row.ours_at,
			row.address, key, name, row.person, row.critical, row.notice, row.we_wrote, row.outreach);
	}
	addresses.delete("");
	const senders = new Map([...addresses].map((address) => [address, senderFacts(sql, address)]));
	const targets = sql.exec<StoredFacts>(
		`SELECT l.*, l.conversation_id AS id, s.place, s.owed, s.later_until FROM conversation_lists l JOIN conversation_state s ON s.conversation_id = l.conversation_id
		WHERE l.conversation_id IN (SELECT value FROM json_each(?1))
			OR (l.address IN (SELECT value FROM json_each(?2)) AND (l.person = 1 OR l.notice = 1 OR l.critical = 1) AND s.place = 'inbox')`,
		ids, JSON.stringify([...addresses]),
	).toArray();
	for (const row of targets) {
		const sender = senders.get(row.address);
		const facts: ListFacts = {
			place: row.place, owed: row.owed, laterUntil: row.later_until, latestAt: row.latest_at ?? "",
			receivedAt: row.received_at, oursAt: row.ours_at, person: row.person === 1, critical: row.critical === 1, notice: row.notice === 1,
			newestNotice: sender?.newestNotice === row.id, newSender: Boolean(sender?.newSender) && row.person === 1,
		};
		const listed = listOf(facts, now);
		sql.exec("UPDATE conversation_lists SET list = ?2, rank = ?3, sort_at = ?4, expires_at = ?5, email_id = ?6 WHERE conversation_id = ?1",
			row.id, listed.list, listed.rank, listed.sortAt, listed.expiresAt, shownEmail(listed.list, { ...row, list: listed.list }) ?? "");
	}
}

const built = new WeakSet<SqlStorage>();
/** Migrations older than 59 replay apply() before the table exists; 59 then lists every conversation. */
function listsBuilt(sql: SqlStorage) {
	if (built.has(sql)) return true;
	if (!sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'conversation_lists'").toArray().length) return false;
	built.add(sql);
	return true;
}

/** Queue the conversations whose list ran out by time (a notice no longer current), so the next settle lists them again. */
export function queueExpired(sql: SqlStorage, now: string) {
	sql.exec(`INSERT INTO conversation_settle_queue SELECT conversation_id FROM conversation_lists l
		WHERE l.expires_at <= ?1 AND NOT EXISTS (SELECT 1 FROM conversation_settle_queue q WHERE q.conversation_id = l.conversation_id)`, now);
}
