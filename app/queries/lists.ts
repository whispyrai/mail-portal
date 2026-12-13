import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import type { CrossMailboxRow, ConversationListRow } from "../../shared/conversation.ts";
import type { ListName, ListPage } from "../../shared/lists.ts";
import { mailApi } from "../../shared/mail-api.ts";
import type { Email } from "~/types";
import { conversationIdOf, useConversationState, type Target } from "./conversations";

/**
 * The one list engine in the app. Every list (an Inbox section, a sender's line, Later, Done, Junk, Trash, Sent, Sending,
 * Drafts) reads pages from the server's list engine, newest page last, by keyset cursor; each row is drawn with its
 * conversation's state as this tab knows it and stays only while that state still puts it in the list. The count is the
 * server's, less the loaded rows that have left since.
 */

export type Hit = { mailboxId: string; email: Email };
/** A row by its conversation: the same id the link to it carries. */
export const hitKey = (hit: Hit) => `${hit.mailboxId}/${conversationIdOf(hit.email)}`;

export function asEmail(row: ConversationListRow): Email {
	return { ...row, subject: row.subject ?? "", sender: row.sender ?? "", recipient: row.recipient ?? "", date: row.date ?? "" };
}

/** Whether a row still belongs to a list, read from its conversation's state: the rule every list and its count follow. */
export function stillIn(list: ListName, row: Target): boolean {
	const place = row.place ?? "inbox";
	switch (list) {
		case "needs-you":
		case "new-senders":
		case "everything-else":
			return place === "inbox" && row.owed !== "them";
		case "waiting":
			return place === "inbox" && row.owed === "them";
		case "later":
		case "done":
		case "junk":
		case "trash":
			return place === list;
		case "sent":
			return place !== "junk" && place !== "trash";
		default:
			return true;
	}
}

/**
 * A list's rows, a page at a time. `first` is a first page already read (the Inbox reads each section's first page in
 * one answer), null while it is on its way: the list then continues after it, once `more()` is asked for. Without
 * `first` the list reads from the top.
 */
export function useList(list: ListName, { mailbox = null, group = null, first, enabled = true }: {
	mailbox?: string | null; group?: string | null; first?: ListPage<CrossMailboxRow> | null; enabled?: boolean;
}) {
	const continues = first !== undefined;
	const query = useInfiniteQuery({
		// A continuation is the pages after the first page it continues; a fresh first page starts a fresh continuation.
		queryKey: ["lists", list, mailbox ?? "", group ?? "", continues ? `after:${first?.nextCursor ?? ""}` : "all"],
		// A list that continues a first page reads on when asked.
		enabled: enabled && !continues,
		retry: 1,
		initialPageParam: (first?.nextCursor ?? null) as string | null,
		queryFn: ({ pageParam, signal }) => mailApi.list(list, { mailbox, group, cursor: pageParam }, AbortSignal.any([signal, AbortSignal.timeout(8_000)])),
		getNextPageParam: (last) => last.nextCursor,
	});
	const drawn = useConversationState();
	const pages = [...(first ? [first] : []), ...(query.data?.pages ?? [])];
	const seen = new Set<string>();
	let left = 0;
	const hits = pages.flatMap((page) => page.items).flatMap((row): Hit[] => {
		const hit = { mailboxId: row.mailboxId, email: drawn(row.mailboxId, asEmail(row)) };
		const key = hitKey(hit);
		if (seen.has(key)) return [];
		seen.add(key);
		if (stillIn(list, hit.email)) return [hit];
		left++;
		return [];
	});
	const hasMore = query.data ? query.hasNextPage : continues && Boolean(first?.nextCursor);
	const loadMore = async () => {
		if (!hasMore || query.isFetching) return;
		await query.fetchNextPage();
	};
	return {
		hits,
		total: Math.max(hits.length, (pages[0]?.total ?? 0) - left),
		pending: continues ? !first : query.isPending,
		error: query.isError && !hits.length,
		moreError: query.isFetchNextPageError,
		loadingMore: query.isFetchingNextPage || (continues && query.isFetching),
		hasMore,
		loadMore: () => void loadMore(),
		retry: () => void query.refetch(),
		/** Read every page, so selecting all or acting on a whole sender takes every row the count names. */
		loadAll: async () => {
			if (!hasMore) return;
			let result = await query.fetchNextPage();
			while (result.hasNextPage && !result.isFetchNextPageError) result = await query.fetchNextPage();
		},
	};
}

/** Every row of a list, read page by page to its end: what acting on a whole sender's line or "all" takes. */
export async function readWholeList(list: ListName, params: { mailbox?: string | null; group?: string | null }): Promise<Hit[]> {
	const hits: Hit[] = [];
	for (let cursor: string | null = null, first = true; first || cursor; first = false) {
		const page = await mailApi.list(list, { ...params, cursor, limit: 100 });
		hits.push(...page.items.map((row) => ({ mailboxId: row.mailboxId, email: asEmail(row) })));
		cursor = page.nextCursor;
	}
	return hits;
}

/** The Inbox's first page of each section, in one round trip. */
export function useInboxPages(mailbox: string | null, enabled: boolean) {
	return useQuery({
		queryKey: ["lists", "inbox", mailbox ?? ""],
		enabled,
		// A mailbox read for the first time since a deploy brings its storage up to date first: one more try finds it ready.
		retry: 1,
		queryFn: ({ signal }) => mailApi.inbox(mailbox, AbortSignal.any([signal, AbortSignal.timeout(8_000)])),
	});
}

/** Everything Else's sender lines after the Inbox's first page of them. */
export function useSenderLines(mailbox: string | null, first: { nextCursor: string | null } | undefined) {
	return useInfiniteQuery({
		queryKey: ["lists", "senders", mailbox ?? ""],
		enabled: false,
		retry: false,
		initialPageParam: first?.nextCursor ?? null,
		queryFn: ({ pageParam, signal }) => mailApi.senders({ mailbox, cursor: pageParam }, signal),
		getNextPageParam: (last) => last.nextCursor,
	});
}
