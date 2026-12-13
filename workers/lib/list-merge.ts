import {
	compareGroups, comparePositions, decodeCursor, encodeCursor, type GroupPosition, type ListName, type Position,
} from "../../shared/lists.ts";
import type { After, GroupLine, HeldCopy, ListAnswer, ListRequest, ListRow } from "../durableObject/list-engine.ts";
import { judgeSenders } from "../durableObject/membership.ts";
import type { MessageCopy } from "../../shared/conversation.ts";
import { identityHash } from "../../shared/message-identity.ts";

/**
 * The one cross-mailbox merge. Each mailbox answers a keyset page after the cursor; the pages merge in the list's one
 * order (shared/lists.ts comparePositions: rank, time, mailbox, conversation), so the same state always reads in the
 * same order and a page boundary falls between two rows, never across one. A one-mailbox list is the same merge of one.
 * A message several of the list's mailboxes hold (one identity, shared/message-identity.ts, however it reached them) is
 * one row, listed where the first of those mailboxes lists it and carrying each copy; counts count it once.
 */
export type ReadMailbox = (mailboxId: string, requests: ListRequest[]) => Promise<ListAnswer[]>;

export type MergedRow = ListRow & { mailboxId: string; copies?: MessageCopy[] };
export type RowsPage = { items: MergedRow[]; total: number; nextCursor: string | null };
export type MergedGroup = Omit<GroupLine, "key"> & { key: string };
export type GroupsPage = { items: MergedGroup[]; nextCursor: string | null };
/** The senders the person's mailboxes, taken together, judge differently from one of them (list-engine.ts Across). */
export type Judged = { known: string[]; pitching: string[] };

/** A page of rows: what fills a screen and a bit, so a change re-renders no more than the eye sees. */
export const PAGE_SIZE = 25;
export const MAX_PAGE_SIZE = 100;

/** Where a mailbox's page starts, given where the merged list's last page ended. */
function afterIn(mailboxId: string, cursor: Position | null): After | null {
	if (!cursor) return null;
	const ties = mailboxId > cursor.mailboxId ? "all" : mailboxId === cursor.mailboxId ? "after" : "none";
	return { rank: cursor.rank, at: cursor.at, ties, conversationId: cursor.conversationId };
}

export const positionOf = (row: MergedRow): Position => ({ rank: row.rank, at: row.latest_at, mailboxId: row.mailboxId, conversationId: row.conversation_id });

/** How many rows the messages held in several mailboxes count beyond one (`held`: each mailbox's identity digests, each once). */
export function extraCopies(held: string[][]) {
	const all = held.flat();
	return all.length - new Set(all).size;
}

/** Which of `mailboxes` hold each identity digest, in the mailboxes' order: the first holds the message's row. */
export function holdersOf(mailboxes: string[], held: Map<string, string[]>) {
	const holders = new Map<string, string[]>();
	for (const mailboxId of mailboxes) {
		for (const key of new Set(held.get(mailboxId) ?? [])) holders.set(key, [...holders.get(key) ?? [], mailboxId]);
	}
	return holders;
}

/** One page of a list over `mailboxes`, after `cursor` (null for the first page). Null when the cursor is not one of ours. */
export async function readRowsPage(read: ReadMailbox, mailboxes: string[], list: ListName, options: {
	cursor?: string | null; limit?: number; group?: string; viewer?: string | null; judged?: Judged;
}): Promise<RowsPage | null> {
	const cursor = decodeCursor<Position>(options.cursor, "row");
	if (options.cursor && !cursor) return null;
	const limit = Math.min(Math.max(options.limit ?? PAGE_SIZE, 1), MAX_PAGE_SIZE);
	const across = { across: mailboxes.length > 1, known: options.judged?.known, pitching: options.judged?.pitching };
	const answers = await Promise.all(mailboxes.map(async (mailboxId) => {
		const [answer] = await read(mailboxId, [{
			kind: "rows", list, after: afterIn(mailboxId, cursor), limit: limit + 1, group: options.group, viewer: options.viewer, ...across,
		}]);
		return answer?.kind === "rows" ? { mailboxId, ...answer } : { mailboxId, rows: [], total: 0, identities: [] };
	}));
	const holders = holdersOf(mailboxes, new Map(answers.map((answer) => [answer.mailboxId, answer.identities])));
	const heldBy = (row: MergedRow) => (row.identity ? holders.get(identityHash(row.identity)) : undefined) ?? [row.mailboxId];
	const merged = answers.flatMap(({ mailboxId, rows }) => rows.map((row): MergedRow => ({ ...row, mailboxId })))
		.sort((a, b) => comparePositions(list, positionOf(a), positionOf(b)));
	// A mailbox that had more rows than it gave may hold rows after its last one: nothing past it is placed yet.
	const horizon = answers.filter(({ rows }) => rows.length > limit)
		.map(({ mailboxId, rows }) => positionOf({ ...rows.at(-1)!, mailboxId }))
		.sort((a, b) => comparePositions(list, a, b))[0];
	const items: MergedRow[] = [];
	let more = Boolean(horizon);
	for (const row of merged) {
		if (horizon && comparePositions(list, positionOf(row), horizon) > 0) break;
		// Another mailbox's copy is the row.
		if (heldBy(row)[0] !== row.mailboxId) continue;
		if (items.length === limit) {
			more = true;
			break;
		}
		items.push(row);
	}
	await withCopies(read, list, across, items, heldBy);
	const last = items.at(-1);
	return {
		items: items.map(({ identity: _identity, ...row }) => row),
		total: answers.reduce((sum, answer) => sum + answer.total, 0) - extraCopies(answers.map((answer) => [...new Set(answer.identities)])),
		nextCursor: more && last ? encodeCursor(positionOf(last)) : null,
	};
}

/** Each row whose message other mailboxes hold carries the copy in each: an action on the row acts in every one. */
async function withCopies(read: ReadMailbox, list: ListName, across: Omit<Extract<ListRequest, { kind: "copies" }>, "kind" | "list" | "identities">,
	rows: MergedRow[], heldBy: (row: MergedRow) => string[]) {
	const shared = rows.filter((row) => heldBy(row).length > 1);
	if (!shared.length) return;
	const asked = new Map<string, Set<string>>();
	for (const row of shared) for (const mailboxId of heldBy(row).slice(1)) asked.set(mailboxId, (asked.get(mailboxId) ?? new Set()).add(row.identity!));
	const found = new Map<string, MessageCopy[]>();
	await Promise.all([...asked].map(async ([mailboxId, identities]) => {
		const [answer] = await read(mailboxId, [{ kind: "copies", list, identities: [...identities], ...across }]);
		for (const copy of answer?.kind === "copies" ? answer.copies : [] as HeldCopy[]) {
			found.set(copy.identity, [...found.get(copy.identity) ?? [], { mailboxId, conversationId: copy.conversationId }]);
		}
	}));
	for (const row of shared) row.copies = [{ mailboxId: row.mailboxId, conversationId: row.conversation_id }, ...found.get(row.identity!) ?? []];
}

/**
 * Judge across the person's mailboxes (`own`, and `shown`) whether each sender who pitched in any of them is new: one
 * that wrote to the sender or decided on them, or mail spanning more than a week across them, makes the sender known
 * everywhere; a pitch in one makes the sender pitching everywhere. Returns where that differs from a mailbox's own view.
 */
export async function judgeSendersAcross(read: ReadMailbox, shown: string[], own: string[]): Promise<Judged> {
	const knowers = [...new Set([...own, ...shown])];
	if (knowers.length < 2) return { known: [], pitching: [] };
	const offered = await Promise.all(knowers.map(async (mailboxId) => (await read(mailboxId, [{ kind: "pitching" }]))[0]));
	const addresses = [...new Set(offered.flatMap((answer) => answer?.kind === "pitching" ? answer.addresses : []))];
	if (!addresses.length) return { known: [], pitching: [] };
	const histories = await Promise.all(knowers.map(async (mailboxId) => (await read(mailboxId, [{ kind: "sender-history", addresses }]))[0]));
	return judgeSenders(histories.flatMap((answer) => answer?.kind === "sender-history" ? answer.senders : []));
}

/**
 * Read lists whose New Senders depend on the person's other mailboxes. The pages are read as each mailbox lists them while
 * the mailboxes judge the senders together; only when the judgement differs from a mailbox's own are the pages read again.
 */
export async function withJudgedSenders<T>(read: ReadMailbox, shown: string[], own: string[], pages: (judged: Judged) => Promise<T>): Promise<T> {
	const none = { known: [], pitching: [] };
	const [first, judged] = await Promise.all([pages(none), judgeSendersAcross(read, shown, own)]);
	return judged.known.length || judged.pitching.length ? pages(judged) : first;
}

/**
 * One page of Everything Else's sender lines over `mailboxes`. A sender's line spans mailboxes: its time is the newest of
 * its conversations anywhere and its count is all of them. Each mailbox offers its next lines after the cursor; their
 * keys are then totalled across every mailbox, and a line whose newest conversation is before the cursor was on an earlier page.
 */
export async function readGroupsPage(read: ReadMailbox, mailboxes: string[], options: { cursor?: string | null; limit?: number; judged?: Judged }): Promise<GroupsPage | null> {
	const cursor = decodeCursor<GroupPosition>(options.cursor, "group");
	if (options.cursor && !cursor) return null;
	const limit = Math.min(Math.max(options.limit ?? PAGE_SIZE, 1), MAX_PAGE_SIZE);
	const across = { across: mailboxes.length > 1, known: options.judged?.known, pitching: options.judged?.pitching };
	const offered = await Promise.all(mailboxes.map(async (mailboxId) => {
		const [answer] = await read(mailboxId, [{ kind: "groups", after: cursor, limit: limit + 1, ...across }]);
		return answer?.kind === "groups" ? answer : { groups: [] };
	}));
	const keys = [...new Set(offered.flatMap((answer) => answer.groups.map((group) => group.key)))];
	const totals = mailboxes.length === 1 ? offered.map((answer) => answer.groups) : await Promise.all(mailboxes.map(async (mailboxId) => {
		const [answer] = await read(mailboxId, [{ kind: "group-totals", keys, ...across }]);
		return answer?.kind === "group-totals" ? answer.groups : [];
	}));
	const lines = new Map<string, MergedGroup & { copies: { key: string; unread: boolean }[] }>();
	for (const { shared = [], ...group } of totals.flat()) {
		const line = lines.get(group.key);
		if (!line) lines.set(group.key, { ...group, copies: shared });
		else {
			const newer = group.at > line.at;
			lines.set(group.key, {
				...(newer ? group : line), count: line.count + group.count, unread: line.unread + group.unread, copies: [...line.copies, ...shared],
			});
		}
	}
	// A message in several of the mailboxes is one conversation of its line, unread while any copy is.
	const counted = [...lines.values()].map(({ copies, ...line }) => {
		const unreadCopies = copies.filter((copy) => copy.unread);
		return {
			...line,
			count: line.count - extraCopies([copies.map((copy) => copy.key)]),
			unread: line.unread - extraCopies([unreadCopies.map((copy) => copy.key)]),
		};
	});
	const after = (line: MergedGroup) => !cursor || compareGroups({ at: line.at, key: line.key }, cursor) > 0;
	const merged = counted.filter(after).sort((a, b) => compareGroups(a, b));
	const items = merged.slice(0, limit);
	const last = items.at(-1);
	const more = merged.length > limit || offered.some((answer) => answer.groups.length > limit);
	return {
		items,
		nextCursor: more && last ? encodeCursor({ at: last.at, key: last.key }) : null,
	};
}
