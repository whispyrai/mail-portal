import { useKumoToastManager } from "@cloudflare/kumo";
import { ClockIcon, TrayIcon } from "@phosphor-icons/react";
import { type InfiniteData, useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";

import { useParams } from "react-router";
import { CrossMailboxRow, useOpenConversation } from "~/components/global/CrossMailboxRow";
import { hitKey, useCrossList } from "~/components/global/cross-list";
import { MailListPage, MoreRows } from "~/components/global/MailPage";
import { EmptyState } from "~/components/ui/EmptyState";
import { ErrorState } from "~/components/ui/ErrorState";
import { formatClock, wallTime } from "~/lib/zoned-time";
import { SkeletonRows } from "~/components/ui/SkeletonRows";
import { usePendingLater } from "~/queries/emails";
import { useMailboxes } from "~/queries/mailboxes";
import { get } from "~/services/api-request";
import { mailApi } from "../../shared/mail-api";
import type { LaterItem } from "../../shared/conversation";

const key = ["later"] as const;
const NONE = new Set<never>();
const returnDay = new Intl.DateTimeFormat("en-US", { weekday: "short", month: "short", day: "numeric", year: "numeric", timeZone: "Africa/Cairo" });
function ReturnTime({ row }: { row: LaterItem }) {
	const date = new Date(row.until);
	const { hour, minute } = wallTime(date);
	return <time dateTime={date.toISOString()} className="grid gap-0.5 text-end">
		<span>{row.state === "due" ? "Due" : "Back"} {returnDay.format(date)}</span>
		<span className="font-medium text-kumo-strong">{formatClock(hour, minute)} Cairo time</span>
	</time>;
}
type Page = { items: LaterItem[]; nextCursor: string | null };

export default function Later() {
	const ids = useMailboxes().data?.map((box) => box.id) ?? [];
	// One pending-Later read per mailbox; a new set of mailboxes remounts the list so those reads keep their order.
	return <LaterList key={ids.join()} mailboxIds={ids} />;
}

function LaterList({ mailboxIds }: { mailboxIds: string[] }) {
	const query = useInfiniteQuery({
		queryKey: key,
		retry: false,
		queryFn: ({ pageParam, signal }) => get<Page>("/api/v1/later", {
			params: pageParam ? { cursor: pageParam } : undefined,
			signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
		}),
		initialPageParam: null as string | null,
		getNextPageParam: (last) => last.nextCursor,
	});
	const cache = useQueryClient();
	const toast = useKumoToastManager();
	const clear = useMutation({
		mutationFn: async ({ mailboxId, conversationId }: LaterItem) => {
			const result = await mailApi.clearLater(mailboxId, conversationId);
			if (result.status !== "cleared") throw new Error("This conversation could not be brought back.");
		},
		onSuccess: (_, row) => {
			cache.setQueryData<InfiniteData<Page>>(key, (previous) => previous && ({
				...previous,
				pages: previous.pages.map((page) => ({ ...page, items: page.items.filter((item) => item.mailboxId !== row.mailboxId || item.conversationId !== row.conversationId) })),
			}));
			void cache.invalidateQueries({ queryKey: ["all-inboxes"] });
			void cache.invalidateQueries({ queryKey: ["emails", row.mailboxId] });
			void cache.invalidateQueries({ queryKey: ["waiting"] });
		},
		onError: (error) => toast.add({ title: "Conversation could not be brought back", description: error.message, variant: "error" }),
	});
	const fetched = query.data?.pages.flatMap((page) => page.items) ?? [];
	const pending = mailboxIds.flatMap((mailboxId) => usePendingLater(mailboxId).flatMap(({ row, until, onlyIfNoReply }): LaterItem[] => {
		const conversationId = row.conversation_id ?? row.thread_id ?? row.id;
		if (!until || fetched.some((item) => item.mailboxId === mailboxId && item.conversationId === conversationId)) return [];
		return [{ mailboxId, conversationId, latestEmailId: row.id, folderId: row.folder_id ?? "", subject: row.subject, sender: row.sender, senderName: row.sender_name ?? null, snippet: row.snippet ?? "", date: row.date, until, onlyIfNoReply: Boolean(onlyIfNoReply), state: "waiting", setBy: null, setAt: new Date().toISOString() }];
	}));
	const rows = (pending.length ? [...fetched, ...pending].sort((a, b) => Number(b.state === "due") - Number(a.state === "due") || a.until.localeCompare(b.until)) : fetched).map((row) => ({
		row,
		email: { id: row.latestEmailId, conversation_id: row.conversationId, folder_id: row.folderId, sender: row.sender ?? "", sender_name: row.senderName, subject: row.subject ?? "", snippet: row.snippet, date: row.date ?? "", read: true, recipient: "", starred: false },
	}));
	const opened = useParams();
	const openConversation = useOpenConversation();
	const keys = useCrossList(rows.map(({ row, email }) => ({ mailboxId: row.mailboxId, email })), { bulk: NONE, open: (hit) => openConversation(hit.mailboxId, hit.email.folder_id ?? "", hit.email) });
	return <MailListPage title="Later" description="Conversations you set aside come back to your Inbox at the time you pick.">
		{query.isPending ? <SkeletonRows /> : query.isError && !query.data ? <ErrorState title="Later Could Not Load" onRetry={() => void query.refetch()} retrying={query.isFetching} />
			: !rows.length ? <EmptyState title="Later Is Clear" description="Mail you set aside returns to your inbox at the time you choose." icon={<ClockIcon size={20} />} />
			: <div role="list" aria-label="Conversations for later">{rows.map(({ row, email }) => <CrossMailboxRow key={`${row.mailboxId}:${row.conversationId}`}
				email={email} mailboxId={row.mailboxId} folderId={row.folderId}
				keyboardTarget={keys.cursor === hitKey({ mailboxId: row.mailboxId, email }) && opened.conversationId !== email.id}
				note={row.onlyIfNoReply ? <span className="text-xs text-kumo-subtle">Only if nobody replies</span> : undefined}
				trailing={<ReturnTime row={row} />}
				menuExtra={[{ key: "clear-later", label: "Bring back now", icon: <TrayIcon size={16} />, run: () => { if (!clear.isPending) clear.mutate(row); } }]} />)}</div>}
		{query.isFetchNextPageError && <ErrorState title="More Conversations Could Not Load" onRetry={() => void query.fetchNextPage()} />}
		{query.isFetchingNextPage && <SkeletonRows count={3} label="Loading more conversations" />}
		<MoreRows enabled={query.hasNextPage && !query.isFetching && !query.isFetchNextPageError} load={() => void query.fetchNextPage()} />
	</MailListPage>;
}
