import { ShieldWarningIcon } from "@phosphor-icons/react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useParams } from "react-router";
import BatchTriageToolbar, { type BulkAction } from "~/components/BatchTriageToolbar";
import { asEmail, CrossMailboxRow, useOpenConversation } from "~/components/global/CrossMailboxRow";
import { hitKey, useCrossList, type Hit } from "~/components/global/cross-list";
import { MailListPage, MoreRows } from "~/components/global/MailPage";
import { EmptyState } from "~/components/ui/EmptyState";
import { ErrorState } from "~/components/ui/ErrorState";
import { SkeletonRows } from "~/components/ui/SkeletonRows";
import { conversationIdOf, inList, useConversationState } from "~/queries/conversations";
import { get } from "~/services/api-request";
import type { CrossMailboxRow as Row } from "../../shared/conversation";
import { Folders } from "../../shared/folders";

const bulk = new Set<BulkAction>(["read", "unread", "trash"]);

/** Junk from every mailbox the person works in, newest first: one place to check what was held back. */
export default function Junk() {
	const query = useInfiniteQuery({
		queryKey: ["junk"],
		retry: false,
		queryFn: ({ pageParam, signal }) => get<{ items: Row[]; nextCursor: string | null }>("/api/v1/junk", {
			params: pageParam ? { cursor: pageParam } : undefined,
			signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
		}),
		initialPageParam: null as string | null,
		getNextPageParam: (last) => last.nextCursor,
	});
	const drawn = useConversationState();
	const hits = (query.data?.pages.flatMap((page) => page.items) ?? []).flatMap((row): Hit[] => {
		const email = drawn(row.mailboxId, asEmail(row));
		return inList(Folders.JUNK, email) ? [{ mailboxId: row.mailboxId, email }] : [];
	});
	const opened = useParams();
	const openConversation = useOpenConversation();
	const rows = useCrossList(hits, { bulk, open: (hit) => openConversation(hit.mailboxId, Folders.JUNK, hit.email) });
	return <MailListPage title="Junk" description="Spam, phishing and blocked senders from all your mailboxes, held back from your Inbox.">
		{query.isPending ? <SkeletonRows /> : query.isError && !query.data ? <ErrorState title="Junk Could Not Load" onRetry={() => void query.refetch()} retrying={query.isFetching} />
			: !hits.length ? <EmptyState title="Junk Is Empty" description="Mail held back as spam or phishing, from any of your mailboxes, shows here." icon={<ShieldWarningIcon size={20} />} />
			: <>
				{rows.picked.length > 0 && <BatchTriageToolbar loadedCount={hits.length} totalCount={hits.length} selectedCount={rows.picked.length} selecting={rows.selecting} allowed={bulk}
					onToggleAll={rows.toggleAll} onClear={rows.clear} onAction={rows.runBulk} onMakeRule={rows.makeRule} />}
				<div role="list" aria-label="Junk">{hits.map((hit) => <CrossMailboxRow key={hitKey(hit)} email={hit.email} mailboxId={hit.mailboxId} folderId={Folders.JUNK} showMailbox listFolder={Folders.JUNK}
					keyboardTarget={rows.cursor === hitKey(hit) && opened.conversationId !== conversationIdOf(hit.email)}
					checked={rows.selection.has(hitKey(hit))} onCheck={(range: boolean) => rows.check(hit, range)} />)}</div>
			</>}
		{query.isFetchNextPageError && <ErrorState title="More Junk Could Not Load" onRetry={() => void query.fetchNextPage()} />}
		{query.isFetchingNextPage && <SkeletonRows count={3} label="Loading more junk" />}
		<MoreRows enabled={query.hasNextPage && !query.isFetching && !query.isFetchNextPageError} load={() => void query.fetchNextPage()} />
		{rows.dialogs}
	</MailListPage>;
}
