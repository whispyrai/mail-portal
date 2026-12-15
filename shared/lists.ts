import type { AiSearchFilters } from "./ai-search-interpreter.ts";
import type { Owed, Place } from "./conversation-state.ts";

/**
 * The lists a person reads, by one name each: the name the API takes, the segment a link carries and the label on
 * screen. The Inbox is four of them (Needs You, Waiting on Them, New Senders, Everything Else); Later, Done, Junk and
 * Trash are the other places; Sent, Sending and Drafts are the mail we wrote.
 */
export const LISTS = [
	"needs-you", "waiting", "new-senders", "everything-else", "later", "done", "junk", "trash", "sent", "sending", "drafts",
] as const;
export type ListName = (typeof LISTS)[number];
export const isListName = (value: unknown): value is ListName => LISTS.includes(value as ListName);

/** Where a conversation is listed: exactly one per conversation, stored and kept by every change to it. */
export const MEMBERSHIPS = ["needs-you", "waiting", "new-senders", "everything-else", "outgoing", "later", "done", "junk", "trash"] as const;
export type Membership = (typeof MEMBERSHIPS)[number];

/** The Inbox's sections, in the order they show. */
export const INBOX_SECTIONS = ["needs-you", "waiting", "new-senders", "everything-else"] as const satisfies readonly Membership[];

export const LIST_LABELS: Record<ListName, string> = {
	"needs-you": "Needs You", waiting: "Waiting on Them", "new-senders": "New Senders", "everything-else": "Everything Else",
	later: "Later", done: "Done", junk: "Junk", trash: "Trash", sent: "Sent", sending: "Sending", drafts: "Drafts",
};

/** A sender whose every message to us came within this long of their first is still meeting us for the first time. */
export const FIRST_CONTACT_SPAN_MS = 7 * 24 * 60 * 60 * 1000;
/** A notice asking for action is current this long; after that it was dealt with elsewhere or is past, and folds away. */
export const NOTICE_SPAN_MS = 14 * 24 * 60 * 60 * 1000;
/** A critical account notice (disabled, payment failed, a new sign-in) holds the top of Needs You until Done, up to a quarter. */
export const CRITICAL_SPAN_MS = 90 * 24 * 60 * 60 * 1000;

/** Needs You's order: critical notices, then people owed an answer, then notices that ask for action. */
export const RANK = { critical: 0, person: 1, notice: 2 } as const;

/** What a conversation's list is decided from. Sender facts are about the sender of its newest received message. */
export interface ListFacts {
	place: Place;
	owed: Owed;
	laterUntil: string | null;
	/** The conversation's newest message that is not a draft or a failed send. */
	latestAt: string;
	/** Its newest received message and our newest live one, when there are any. */
	receivedAt: string | null;
	oursAt: string | null;
	/** A person wrote it (not a notification, newsletter, receipt or automatic answer). */
	person: boolean;
	/** The newest received message is a critical account notice from its genuine sender, or a notice asking for action. */
	critical: boolean;
	notice: boolean;
	/** Of the sender's current notices in the Inbox, this conversation holds the newest: one notice per sender ranks. */
	newestNotice: boolean;
	/** A first-time cold sender: never written to, no Allow or Block, selling, every message within a week of the first. */
	newSender: boolean;
}

export interface Listed {
	list: Membership;
	rank: number;
	sortAt: string;
	/** When the decision runs out by time alone (a notice stops being current); null when only a change can move it. */
	expiresAt: string | null;
}

const plus = (at: string, ms: number) => new Date(Date.parse(at) + ms).toISOString();

/**
 * The one rule for where a conversation is listed. Later, Done, Junk and Trash are its place. In the Inbox: what waits on
 * them is Waiting on Them; a critical notice, a person owed an answer and a current notice are Needs You; a first-time cold
 * sender is New Senders; everything else is Everything Else. A conversation that is only our own mail and waits on nobody
 * (a campaign copy, a note we sent) is in no Inbox section: it reads under Sent.
 */
export function listOf(facts: ListFacts, now: string): Listed {
	const { place } = facts;
	if (place === "later") return { list: "later", rank: 0, sortAt: facts.laterUntil ?? facts.latestAt, expiresAt: null };
	if (place !== "inbox") return { list: place, rank: 0, sortAt: facts.latestAt, expiresAt: null };
	if (facts.owed === "them") return { list: "waiting", rank: 0, sortAt: facts.oursAt ?? facts.latestAt, expiresAt: null };
	const received = facts.receivedAt;
	if (!received) return { list: "outgoing", rank: 0, sortAt: facts.latestAt, expiresAt: null };
	const current = (span: number) => facts.newestNotice && plus(received, span) > now;
	if (facts.critical && current(CRITICAL_SPAN_MS)) {
		return { list: "needs-you", rank: RANK.critical, sortAt: received, expiresAt: plus(received, CRITICAL_SPAN_MS) };
	}
	if (facts.person) {
		if (facts.newSender) return { list: "new-senders", rank: 0, sortAt: received, expiresAt: null };
		if (facts.owed === "us") return { list: "needs-you", rank: RANK.person, sortAt: received, expiresAt: null };
		return { list: "everything-else", rank: 0, sortAt: received, expiresAt: null };
	}
	if ((facts.notice || facts.critical) && current(NOTICE_SPAN_MS)) {
		return { list: "needs-you", rank: RANK.notice, sortAt: received, expiresAt: plus(received, NOTICE_SPAN_MS) };
	}
	return { list: "everything-else", rank: 0, sortAt: received, expiresAt: null };
}

/** The membership a list reads; Sent, Sending and Drafts are read from the mail itself. */
export const membershipOf = (list: ListName): Membership | null => (MEMBERSHIPS as readonly string[]).includes(list) ? list as Membership : null;

/** Later reads soonest first; every other list newest first. */
export const ascending = (list: ListName) => list === "later";

/** A row's position in a list, and the one order every list and the cross-mailbox merge follow. */
export interface Position { rank: number; at: string; mailboxId: string; conversationId: string }

export function comparePositions(list: ListName, a: Position, b: Position): number {
	if (a.rank !== b.rank) return a.rank - b.rank;
	if (a.at !== b.at) return (a.at < b.at ? -1 : 1) * (ascending(list) ? 1 : -1);
	if (a.mailboxId !== b.mailboxId) return a.mailboxId < b.mailboxId ? -1 : 1;
	return a.conversationId < b.conversationId ? -1 : a.conversationId > b.conversationId ? 1 : 0;
}

/** Everything Else reads one line per sender; a line's position is its newest conversation, then its key. */
export interface GroupPosition { at: string; key: string }
export const compareGroups = (a: GroupPosition, b: GroupPosition) => (a.at !== b.at ? (a.at < b.at ? 1 : -1) : a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

/** A page boundary, opaque to the app: the last row (or sender line) a page held. */
/** Where the next page starts: a row's position, a sender line's, or (search) how many hits each mailbox has given. */
export type Cursor = Position | GroupPosition | { taken: Record<string, number> };

export function encodeCursor(cursor: Cursor): string {
	return btoa(unescape(encodeURIComponent(JSON.stringify(cursor)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const SHAPES = {
	row: (parsed: Position) => typeof parsed.rank === "number" && typeof parsed.at === "string" && typeof parsed.mailboxId === "string" && typeof parsed.conversationId === "string",
	group: (parsed: GroupPosition) => typeof parsed.at === "string" && typeof parsed.key === "string",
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

/** One sender's line in Everything Else, across the person's mailboxes: their conversations fold under it until opened. */
export interface SenderLine { key: string; at: string; count: number; unread: number; name: string; address: string; subject: string | null }

/** The Inbox's first page of each section, in one answer. */
export interface InboxPages<Row> {
	"needs-you": ListPage<Row>;
	waiting: ListPage<Row>;
	"new-senders": ListPage<Row>;
	senders: { items: SenderLine[]; nextCursor: string | null };
}
