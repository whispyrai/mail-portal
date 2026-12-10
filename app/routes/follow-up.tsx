import { Button, useKumoToastManager } from "@cloudflare/kumo";
import { ClockCountdownIcon, SparkleIcon, XIcon } from "@phosphor-icons/react";
import { type InfiniteData, useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useParams } from "react-router";
import { useListConversation } from "~/components/global/list-conversation";
import { asEmail, CrossMailboxRow, useOpenConversation } from "~/components/global/CrossMailboxRow";
import { hitKey, useCrossList } from "~/components/global/cross-list";
import { MailListPage, MoreRows } from "~/components/global/MailPage";
import { EmptyState } from "~/components/ui/EmptyState";
import { ErrorState } from "~/components/ui/ErrorState";
import { SkeletonRows } from "~/components/ui/SkeletonRows";
import { useUIStore } from "~/hooks/useUIStore";
import { recipientOf } from "~/lib/mail-participants";
import { useRowOverrides } from "~/queries/emails";
import { followUpKey, type FollowUpPage } from "~/queries/ai";
import { get } from "~/services/api-request";
import { mailApi } from "../../shared/mail-api";
import type { CrossMailboxRow as Row } from "../../shared/conversation";

const key = followUpKey;
const NONE = new Set<never>();
type Page = FollowUpPage;

export default function FollowUp() {
	const query = useInfiniteQuery({
		queryKey: key,
		retry: false,
		queryFn: ({ pageParam, signal }) => get<Page>("/api/v1/follow-up", {
			params: pageParam ? { cursor: pageParam } : undefined,
			signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
		}),
		initialPageParam: null as string | null,
		getNextPageParam: (last) => last.nextCursor,
	});
	const cache = useQueryClient();
	const toast = useKumoToastManager();
	const conversation = useListConversation();
	const requestThreadAction = useUIStore((state) => state.requestThreadAction);
	const dismiss = useMutation({
		mutationFn: ({ mailboxId, conversation_id }: Row) => mailApi.dismissFollowUp(mailboxId, conversation_id),
		onSuccess: (_, row) => cache.setQueryData<InfiniteData<Page>>(key, (previous) => previous && ({
			...previous,
			pages: previous.pages.map((page) => ({
				...page,
				items: page.items.filter((item) => item.mailboxId !== row.mailboxId || item.conversation_id !== row.conversation_id),
				...(page.total !== undefined && { total: Math.max(0, page.total - 1) }),
			})),
		})),
		onError: (error) => toast.add({ title: "Follow-up could not be dismissed", description: error.message, variant: "error" }),
	});
	const override = useRowOverrides();
	// Every row here is waiting on a reply: the page says so once, so no row carries its own status.
	const rows = (query.data?.pages.flatMap((page) => page.items) ?? []).flatMap((row) => {
		const email = override(asEmail({ ...row, ai_label: null }));
		return email ? [{ row, email }] : [];
	});
	const opened = useParams();
	const reading = Boolean(opened.conversationId);
	const openConversation = useOpenConversation();
	const keys = useCrossList(rows.map(({ row, email }) => ({ mailboxId: row.mailboxId, email })), { bulk: NONE, open: (hit) => openConversation(hit.mailboxId, hit.email.folder_id ?? "sent", hit.email) });
	const total = query.data?.pages[0]?.total;
	return <MailListPage title="Follow Up" description={total === undefined || !rows.length
		? "Mail you sent at least three days ago that’s still waiting for a reply."
		: `${total} ${total === 1 ? "conversation" : "conversations"} you sent at least three days ago ${total === 1 ? "is" : "are"} still waiting for a reply.`}>
		{query.isPending ? <SkeletonRows /> : query.isError && !query.data ? <ErrorState title="Follow Up Could Not Load" onRetry={() => void query.refetch()} retrying={query.isFetching} />
			: !rows.length ? <EmptyState title="You Are Caught Up" icon={<ClockCountdownIcon size={20} />} />
			: <div role="list" aria-label="Conversations waiting for a reply">{rows.map(({ row, email }) => {
				const recipient = recipientOf(email.recipient);
				const company = row.follow_up_company || recipient.company;
				return <CrossMailboxRow key={`${row.mailboxId}:${row.conversation_id}`} email={email} mailboxId={row.mailboxId} folderId={row.folder_id}
					keyboardTarget={keys.cursor === hitKey({ mailboxId: row.mailboxId, email }) && opened.conversationId !== email.id}
					correspondent={{ address: recipient.address, name: row.follow_up_name || recipient.name }}
					note={company && <span dir="auto" className="truncate text-xs text-kumo-subtle">{company}</span>}
					action={<Button variant="ghost" size="sm" shape={reading ? "square" : undefined} className="shrink-0 text-ai" aria-label="Draft follow-up" icon={<SparkleIcon size={15} />} onClick={() => {
						// The conversation opens and its reply starts there, under the thread, once it has loaded.
						conversation.open(row.mailboxId, row.folder_id, row.id);
						requestThreadAction({ emailId: row.id, action: "reply", aiDraft: "follow-up" });
					}}>{!reading && <span>Draft<span className="hidden @xl:inline"> follow-up</span></span>}</Button>}
					menuExtra={[{ key: "dismiss", label: "Dismiss", icon: <XIcon size={16} />, run: () => { if (!dismiss.isPending) dismiss.mutate(row); } }]} />;
			})}</div>}
		{query.isFetchNextPageError && <ErrorState title="More Conversations Could Not Load" onRetry={() => void query.fetchNextPage()} />}
		{query.isFetchingNextPage && <SkeletonRows count={3} label="Loading more conversations" />}
		<MoreRows enabled={query.hasNextPage && !query.isFetching && !query.isFetchNextPageError} load={() => void query.fetchNextPage()} />
	</MailListPage>;
}
