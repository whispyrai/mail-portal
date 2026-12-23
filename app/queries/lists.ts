import { useInfiniteQuery } from "@tanstack/react-query";
import type { ConversationListRow } from "../../shared/conversation.ts";
import type { ListName } from "../../shared/lists.ts";
import { mailApi } from "../../shared/mail-api.ts";
import type { Email } from "~/types";
import { conversationIdOf, useConversationState, type Target } from "./conversations";

/**
 * The one list engine in the app. Every list (Inbox, Done, Junk, Trash, Sent, Sending, Drafts) reads pages from the server's list engine, newest page last, by keyset cursor; each row is drawn with its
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
		case "inbox":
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

/** A list's rows, a page at a time. */
export function useList(list: ListName, { mailbox = null, enabled = true }: { mailbox?: string | null; enabled?: boolean }) {
	const query = useInfiniteQuery({
		queryKey: ["lists", list, mailbox ?? ""],
		enabled,
		// A mailbox read for the first time since a deploy brings its storage up to date first: one more try finds it ready.
		retry: 1,
		initialPageParam: null as string | null,
		queryFn: ({ pageParam, signal }) => mailApi.list(list, { mailbox, cursor: pageParam }, AbortSignal.any([signal, AbortSignal.timeout(8_000)])),
		getNextPageParam: (last) => last.nextCursor,
	});
	const drawn = useConversationState();
	const pages = query.data?.pages ?? [];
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
	const loadMore = async () => {
		if (!query.hasNextPage || query.isFetching) return;
		await query.fetchNextPage();
	};
	return {
		hits,
		total: Math.max(hits.length, (pages[0]?.total ?? 0) - left),
		pending: query.isPending,
		error: query.isError && !hits.length,
		moreError: query.isFetchNextPageError,
		loadingMore: query.isFetchingNextPage,
		hasMore: query.hasNextPage,
		canLoadMore: query.hasNextPage && !query.isFetching && !query.isFetchNextPageError,
		loadMore: () => void loadMore(),
		retry: () => void query.refetch(),
		/** Read every page, so selecting all takes every row the count names. */
		loadAll: async () => {
			if (!query.hasNextPage) return;
			let result = await query.fetchNextPage();
			while (result.hasNextPage && !result.isFetchNextPageError) result = await query.fetchNextPage();
		},
	};
}
