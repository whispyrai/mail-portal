import { useKumoToastManager } from "@cloudflare/kumo";
import { ClockIcon, TrayIcon } from "@phosphor-icons/react";
import { type InfiniteData, useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";

import { CrossMailboxRow } from "~/components/global/CrossMailboxRow";
import { MailPage, MoreRows } from "~/components/global/MailPage";
import { EmptyState } from "~/components/ui/EmptyState";
import { ErrorState } from "~/components/ui/ErrorState";
import { Moment } from "~/components/ui/Moment";
import { SkeletonRows } from "~/components/ui/SkeletonRows";
import { mailApi } from "../../shared/mail-api";
import type { LaterItem } from "../../shared/conversation";

const key = ["later"] as const;
type Page = { items: LaterItem[]; nextCursor: string | null };

export default function Later() {
	const query = useInfiniteQuery({
		queryKey: key,
		queryFn: ({ pageParam }) => mailApi.later(pageParam),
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
			void cache.invalidateQueries({ queryKey: ["follow-up"] });
		},
		onError: (error) => toast.add({ title: "Conversation could not be brought back", description: error.message, variant: "error" }),
	});
	const rows = query.data?.pages.flatMap((page) => page.items) ?? [];
	return <MailPage title="Later">
		{query.isPending ? <SkeletonRows /> : query.isError && !query.data ? <ErrorState title="Later Could Not Load" onRetry={() => void query.refetch()} retrying={query.isFetching} />
			: !rows.length ? <EmptyState title="Later Is Clear" description="Mail you set aside and follow-up reminders wait here." icon={<ClockIcon size={20} />} />
			: <div role="list" aria-label="Conversations for later">{rows.map((row) => <CrossMailboxRow key={`${row.mailboxId}:${row.conversationId}`}
				email={{ id: row.latestEmailId, conversation_id: row.conversationId, sender: row.sender ?? "", sender_name: row.senderName, subject: row.subject ?? "", snippet: row.snippet, date: row.date ?? "", read: true, recipient: "", starred: false }}
				mailboxId={row.mailboxId} folderId={row.folderId}
				note={row.onlyIfNoReply ? <span className="text-xs text-kumo-subtle">Only if nobody replies</span> : undefined}
				trailing={<><span>{row.state === "due" ? "Due" : "Back"}</span><Moment date={new Date(row.until)} /></>}
				menuExtra={[{ key: "clear-later", label: "Bring back now", icon: <TrayIcon size={16} />, run: () => { if (!clear.isPending) clear.mutate(row); } }]} />)}</div>}
		{query.isFetchNextPageError && <ErrorState title="More Conversations Could Not Load" onRetry={() => void query.fetchNextPage()} />}
		{query.isFetchingNextPage && <SkeletonRows count={3} label="Loading more conversations" />}
		<MoreRows enabled={query.hasNextPage && !query.isFetching && !query.isFetchNextPageError} load={() => void query.fetchNextPage()} />
	</MailPage>;
}
