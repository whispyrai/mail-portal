import type { AiSearchFilters } from "./ai-search-interpreter.ts";

/**
 * The lists a person reads, by one name each: the name the API takes, the segment a link carries and the label on
 * screen. Inbox, Done, Junk and Trash are where a conversation is; Sent, Sending and Drafts are the mail we wrote.
 */
export const LISTS = ["inbox", "done", "junk", "trash", "sent", "sending", "drafts"] as const;
export type ListName = (typeof LISTS)[number];
export const isListName = (value: unknown): value is ListName => LISTS.includes(value as ListName);

/**
 * Where a conversation is listed: exactly one per conversation, stored and kept by every change to it. The Inbox holds
 * the conversations there that hold a received message, by the newest of them; one that is only our own mail is
 * `outgoing`, read under Sent. Done, Junk and Trash read by their newest message.
 */
const MEMBERSHIPS = ["inbox", "outgoing", "done", "junk", "trash"] as const;
export type Membership = (typeof MEMBERSHIPS)[number];

export const LIST_LABELS: Record<ListName, string> = {
	inbox: "Inbox", done: "Done", junk: "Junk", trash: "Trash", sent: "Sent", sending: "Sending", drafts: "Drafts",
};

/** The membership a list reads; Sent, Sending and Drafts are read from the mail itself. */
export const membershipOf = (list: ListName): Membership | null => (MEMBERSHIPS as readonly string[]).includes(list) ? list as Membership : null;

/** A row's position in a list, and the one order every list and the cross-mailbox merge follow: newest first. */
export interface Position { at: string; mailboxId: string; conversationId: string }

export function comparePositions(a: Position, b: Position): number {
	if (a.at !== b.at) return a.at < b.at ? 1 : -1;
	if (a.mailboxId !== b.mailboxId) return a.mailboxId < b.mailboxId ? -1 : 1;
	return a.conversationId < b.conversationId ? -1 : a.conversationId > b.conversationId ? 1 : 0;
}

/** Where the next page starts, opaque to the app: a row's position, or (search) how many hits each mailbox has given. */
export type Cursor = Position | { taken: Record<string, number> };

export function encodeCursor(cursor: Cursor): string {
	return btoa(unescape(encodeURIComponent(JSON.stringify(cursor)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const SHAPES = {
	row: (parsed: Position) => typeof parsed.at === "string" && typeof parsed.mailboxId === "string" && typeof parsed.conversationId === "string",
	taken: (parsed: { taken: Record<string, number> }) => Boolean(parsed.taken) && typeof parsed.taken === "object" && Object.values(parsed.taken).every(Number.isSafeInteger),
};

export function decodeCursor<T extends Cursor>(value: string | null | undefined, shape: keyof typeof SHAPES): T | null {
	if (!value) return null;
	try {
		const parsed = JSON.parse(decodeURIComponent(escape(atob(value.replace(/-/g, "+").replace(/_/g, "/")))));
		return parsed && SHAPES[shape](parsed) ? parsed : null;
	} catch {
		return null;
	}
}

/** One page of a search across mailboxes: hits in relevance order, how many match, the filters the query was read as. */
export type SearchPage<Hit> = { items: Hit[]; total: number; filters: AiSearchFilters | null; nextCursor: string | null };

/** One page of a list as the API answers it: rows across mailboxes in the list's order, its count, and where the next page starts. */
export interface ListPage<Row> { items: Row[]; total: number; nextCursor: string | null }
