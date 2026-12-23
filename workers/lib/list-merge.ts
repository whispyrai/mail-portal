import { comparePositions, decodeCursor, encodeCursor, type ListName, type Position } from "../../shared/lists.ts";
import type { After, HeldCopy, ListAnswer, ListRequest, ListRow } from "../durableObject/list-engine.ts";
import type { MessageCopy } from "../../shared/conversation.ts";
import { identityHash } from "../../shared/message-identity.ts";

/**
 * The one cross-mailbox merge. Each mailbox answers a keyset page after the cursor; the pages merge in the list's one
 * order (shared/lists.ts comparePositions: time, mailbox, conversation), so the same state always reads in the
 * same order and a page boundary falls between two rows, never across one. A one-mailbox list is the same merge of one.
 * A message several of the list's mailboxes hold (one identity, shared/message-identity.ts, however it reached them) is
 * one row, listed where the first of those mailboxes lists it and carrying each copy, unread while any copy is; counts
 * count it once.
 */
export type ReadMailbox = (mailboxId: string, requests: ListRequest[]) => Promise<ListAnswer[]>;

export type MergedRow = ListRow & { mailboxId: string; copies?: MessageCopy[] };
export type RowsPage = { items: MergedRow[]; total: number; nextCursor: string | null };

/** A page of rows: what fills a screen and a bit, so a change re-renders no more than the eye sees. */
export const PAGE_SIZE = 25;
export const MAX_PAGE_SIZE = 100;

/** Where a mailbox's page starts, given where the merged list's last page ended. */
function afterIn(mailboxId: string, cursor: Position | null): After | null {
	if (!cursor) return null;
	const ties = mailboxId > cursor.mailboxId ? "all" : mailboxId === cursor.mailboxId ? "after" : "none";
	return { at: cursor.at, ties, conversationId: cursor.conversationId };
}

export const positionOf = (row: MergedRow): Position => ({ at: row.latest_at, mailboxId: row.mailboxId, conversationId: row.conversation_id });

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
	cursor?: string | null; limit?: number; viewer?: string | null;
}): Promise<RowsPage | null> {
	const cursor = decodeCursor<Position>(options.cursor, "row");
	if (options.cursor && !cursor) return null;
	const limit = Math.min(Math.max(options.limit ?? PAGE_SIZE, 1), MAX_PAGE_SIZE);
	const across = mailboxes.length > 1;
	const answers = await Promise.all(mailboxes.map(async (mailboxId) => {
		const [answer] = await read(mailboxId, [{
			kind: "rows", list, after: afterIn(mailboxId, cursor), limit: limit + 1, viewer: options.viewer, across,
		}]);
		return answer?.kind === "rows" ? { mailboxId, ...answer } : { mailboxId, rows: [], total: 0, identities: [] };
	}));
	const holders = holdersOf(mailboxes, new Map(answers.map((answer) => [answer.mailboxId, answer.identities])));
	const heldBy = (row: MergedRow) => (row.identity ? holders.get(identityHash(row.identity)) : undefined) ?? [row.mailboxId];
	const merged = answers.flatMap(({ mailboxId, rows }) => rows.map((row): MergedRow => ({ ...row, mailboxId })))
		.sort((a, b) => comparePositions(positionOf(a), positionOf(b)));
	// A mailbox that had more rows than it gave may hold rows after its last one: nothing past it is placed yet.
	const horizon = answers.filter(({ rows }) => rows.length > limit)
		.map(({ mailboxId, rows }) => positionOf({ ...rows.at(-1)!, mailboxId }))
		.sort((a, b) => comparePositions(a, b))[0];
	const items: MergedRow[] = [];
	let more = Boolean(horizon);
	for (const row of merged) {
		if (horizon && comparePositions(positionOf(row), horizon) > 0) break;
		// Another mailbox's copy is the row.
		if (heldBy(row)[0] !== row.mailboxId) continue;
		if (items.length === limit) {
			more = true;
			break;
		}
		items.push(row);
	}
	await withCopies(read, list, items, heldBy);
	// The next page starts after everything placed here: the last row shown, or, when copies left the page short, the horizon.
	const end = items.length === limit ? positionOf(items.at(-1)!) : horizon;
	const nextCursor = more && end ? encodeCursor(end) : null;
	if (!items.length && nextCursor) return readRowsPage(read, mailboxes, list, { ...options, cursor: nextCursor });
	return {
		items: items.map(({ identity: _identity, ...row }) => row),
		total: answers.reduce((sum, answer) => sum + answer.total, 0) - extraCopies(answers.map((answer) => [...new Set(answer.identities)])),
		nextCursor,
	};
}

/** The copy a held message is in one mailbox. */
export const copyIn = (mailboxId: string, { conversationId, read, stateSeq }: HeldCopy): MessageCopy => ({ mailboxId, conversationId, read, stateSeq });

/** Each row whose message other mailboxes hold carries the copy in each: an action on the row acts in every one. */
async function withCopies(read: ReadMailbox, list: ListName, rows: MergedRow[], heldBy: (row: MergedRow) => string[]) {
	const shared = rows.filter((row) => heldBy(row).length > 1);
	if (!shared.length) return;
	const asked = new Map<string, Set<string>>();
	for (const row of shared) for (const mailboxId of heldBy(row).slice(1)) asked.set(mailboxId, (asked.get(mailboxId) ?? new Set()).add(row.identity!));
	const found = new Map<string, MessageCopy[]>();
	await Promise.all([...asked].map(async ([mailboxId, identities]) => {
		const [answer] = await read(mailboxId, [{ kind: "copies", list, identities: [...identities] }]);
		for (const copy of answer?.kind === "copies" ? answer.copies : [] as HeldCopy[]) {
			found.set(copy.identity, [...found.get(copy.identity) ?? [], copyIn(mailboxId, copy)]);
		}
	}));
	for (const row of shared) {
		const elsewhere = found.get(row.identity!) ?? [];
		row.copies = [{ mailboxId: row.mailboxId, conversationId: row.conversation_id, read: row.thread_unread_count === 0, stateSeq: row.state_seq ?? null }, ...elsewhere];
		if (elsewhere.some((copy) => !copy.read)) row.thread_unread_count = 1;
	}
}
