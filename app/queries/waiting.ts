import { useKumoToastManager } from "@cloudflare/kumo";
import { type InfiniteData, useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { mailboxPath } from "../../shared/api-request.ts";
import type { CrossMailboxRow, WaitingDraft } from "../../shared/conversation.ts";
import { mailApi } from "../../shared/mail-api.ts";
import { get } from "~/services/api-request";

export type WaitingPage = { items: CrossMailboxRow[]; nextCursor: string | null };

/** Waiting on them in one mailbox, or across the person's own mailboxes (All Inboxes). */
export const waitingKey = (mailboxId?: string) => ["waiting", mailboxId ?? "all"] as const;

/** The follow-ups written ahead for the first rows of one Waiting on them list, keyed by those rows. */
export const waitingDraftsQuery = (key: readonly unknown[]) => ({
	queryKey: key,
	queryFn: ({ signal }: { signal: AbortSignal }) => get<{ drafts: WaitingDraft[] }>(key[1] === "all" ? "/api/v1/waiting/drafts" : `${mailboxPath(String(key[1]))}/waiting/drafts`, {
		signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
	}).then((result) => result.drafts),
	staleTime: Number.POSITIVE_INFINITY,
	retry: false,
});

/** The conversations they owe us a reply in, newest first. The list answers at once; the follow-ups for its first rows are written after it lands. */
export function useWaitingList(mailboxId: string | undefined, enabled: boolean) {
	const list = useInfiniteQuery({
		queryKey: waitingKey(mailboxId),
		enabled,
		retry: false,
		queryFn: ({ pageParam, signal }) => get<WaitingPage>(mailboxId ? `${mailboxPath(mailboxId)}/waiting` : "/api/v1/waiting", {
			params: pageParam ? { cursor: pageParam } : undefined,
			signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
		}),
		initialPageParam: null as string | null,
		getNextPageParam: (last) => last.nextCursor,
	});
	const firstRows = list.data?.pages[0]?.items.slice(0, 10).map((row) => row.id).join(",");
	useQuery({ ...waitingDraftsQuery(["waiting-drafts", mailboxId ?? "all", firstRows]), enabled: enabled && Boolean(firstRows) });
	return list;
}

/** Stop waiting on a conversation: it leaves every Waiting on them list at once, until we write in it again. */
export function useStopWaiting() {
	const cache = useQueryClient();
	const toast = useKumoToastManager();
	return useMutation({
		mutationFn: ({ mailboxId, conversationId }: { mailboxId: string; conversationId: string }) => mailApi.stopWaiting(mailboxId, conversationId),
		onSuccess: (_, { mailboxId, conversationId }) => {
			cache.setQueriesData<InfiniteData<WaitingPage>>({ queryKey: ["waiting"] }, (previous) => previous && ({
				...previous,
				pages: previous.pages.map((page) => ({ ...page, items: page.items.filter((item) => item.mailboxId !== mailboxId || item.conversation_id !== conversationId) })),
			}));
			void cache.invalidateQueries({ queryKey: ["emails", mailboxId] });
		},
		onError: (error) => toast.add({ title: "Couldn’t stop waiting on this conversation", description: error.message, variant: "error" }),
	});
}
