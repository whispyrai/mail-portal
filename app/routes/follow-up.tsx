import { Button, useKumoToastManager } from "@cloudflare/kumo";
import { ArrowBendUpLeftIcon, SparkleIcon, XIcon } from "@phosphor-icons/react";
import { type InfiniteData, useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useListConversation } from "~/components/global/list-conversation";
import { asEmail, CrossMailboxRow } from "~/components/global/CrossMailboxRow";
import { MailListPage, MoreRows } from "~/components/global/MailPage";
import { EmptyState } from "~/components/ui/EmptyState";
import { ErrorState } from "~/components/ui/ErrorState";
import { SkeletonRows } from "~/components/ui/SkeletonRows";
import { useUIStore } from "~/hooks/useUIStore";
import { useRowOverrides } from "~/queries/emails";
import { mailApi } from "../../shared/mail-api";
import type { CrossMailboxRow as Row } from "../../shared/conversation";

const key = ["follow-up"] as const;
type Page = { items: Row[]; nextCursor: string | null };

function recipient(value: string) {
	const match = /(?:(.*?)\s*<)?([\w.!#$%&'*+/=?^_`{|}~-]+@[\w.-]+)/.exec(value);
	if (!match) return { address: "", name: value };
	const [, display, address] = match;
	const [local, domain] = address.split("@");
	const businessDomain = !/^(?:gmail|hotmail|outlook|yahoo|icloud)\./i.test(domain);
	const name = display?.trim().replace(/^"|"$/g, "") || local;
	return { address, name, company: businessDomain ? domain : null };
}

export default function FollowUp() {
	const query = useInfiniteQuery({
		queryKey: key,
		queryFn: ({ pageParam }) => mailApi.followUp(pageParam),
		initialPageParam: null as string | null,
		getNextPageParam: (last) => last.nextCursor,
	});
	const cache = useQueryClient();
	const toast = useKumoToastManager();
	const conversation = useListConversation();
	const startCompose = useUIStore((state) => state.startCompose);
	const dismiss = useMutation({
		mutationFn: ({ mailboxId, conversation_id }: Row) => mailApi.dismissFollowUp(mailboxId, conversation_id),
		onSuccess: (_, row) => cache.setQueryData<InfiniteData<Page>>(key, (previous) => previous && ({
			...previous,
			pages: previous.pages.map((page) => ({ ...page, items: page.items.filter((item) => item.mailboxId !== row.mailboxId || item.conversation_id !== row.conversation_id) })),
		})),
		onError: (error) => toast.add({ title: "Follow-up could not be dismissed", description: error.message, variant: "error" }),
	});
	const override = useRowOverrides();
	const rows = (query.data?.pages.flatMap((page) => page.items) ?? []).flatMap((row) => {
		const email = override(asEmail(row));
		return email ? [{ row, email }] : [];
	});
	return <MailListPage title="Follow Up">
		{query.isPending ? <SkeletonRows /> : query.isError && !query.data ? <ErrorState title="Follow Up Could Not Load" onRetry={() => void query.refetch()} retrying={query.isFetching} />
			: !rows.length ? <EmptyState title="You Are Caught Up" description="Mail waiting three days for a reply lands here." icon={<ArrowBendUpLeftIcon size={20} />} />
			: <div role="list" aria-label="Conversations waiting for a reply">{rows.map(({ row, email }) => <CrossMailboxRow key={`${row.mailboxId}:${row.conversation_id}`} email={email} mailboxId={row.mailboxId} folderId={row.folder_id}
				correspondent={recipient(email.recipient)}
				note={<span dir="ltr" className="truncate text-xs text-kumo-subtle">{recipient(email.recipient).company ?? recipient(email.recipient).address}</span>}
				action={<Button variant="ghost" size="sm" className="shrink-0 text-ai" aria-label="Draft follow-up" icon={<SparkleIcon size={15} />} onClick={(event) => {
					event.stopPropagation();
					conversation.open(row.mailboxId, row.folder_id, row.id);
					startCompose({ mode: "reply", originalEmail: asEmail(row), aiDraft: "follow-up" });
				}}><span className="hidden sm:inline">Draft follow-up</span></Button>}
				menuExtra={[{ key: "dismiss", label: "Dismiss", icon: <XIcon size={16} />, run: () => { if (!dismiss.isPending) dismiss.mutate(row); } }]} />)}</div>}
		{query.isFetchNextPageError && <ErrorState title="More Conversations Could Not Load" onRetry={() => void query.fetchNextPage()} />}
		{query.isFetchingNextPage && <SkeletonRows count={3} label="Loading more conversations" />}
		<MoreRows enabled={query.hasNextPage && !query.isFetching && !query.isFetchNextPageError} load={() => void query.fetchNextPage()} />
	</MailListPage>;
}
