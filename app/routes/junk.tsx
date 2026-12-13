import { ShieldWarningIcon } from "@phosphor-icons/react";
import { useParams, useSearchParams } from "react-router";
import BatchTriageToolbar, { type BulkAction } from "~/components/BatchTriageToolbar";
import { CrossMailboxRow, useOpenConversation } from "~/components/global/CrossMailboxRow";
import { useCrossList } from "~/components/global/cross-list";
import { hitKey, useList } from "~/queries/lists";
import { MailListPage, MoreRows } from "~/components/global/MailPage";
import { EmptyState } from "~/components/ui/EmptyState";
import { ErrorState } from "~/components/ui/ErrorState";
import { SkeletonRows } from "~/components/ui/SkeletonRows";
import { conversationIdOf } from "~/queries/conversations";
import { Folders } from "../../shared/folders";

const bulk = new Set<BulkAction>(["read", "unread", "trash"]);

/** Junk from every mailbox the person works in, newest first: one place to check what was held back. */
export default function Junk() {
	const list = useList("junk", { mailbox: useSearchParams()[0].get("mailbox") });
	const hits = list.hits;
	const opened = useParams();
	const openConversation = useOpenConversation();
	const rows = useCrossList(hits, { bulk, open: (hit) => openConversation(hit.mailboxId, Folders.JUNK, hit.email), loadAll: list.hasMore ? list.loadAll : undefined });
	return <MailListPage title="Junk" description="Spam, phishing and blocked senders from all your mailboxes, held back from your Inbox.">
		{list.pending ? <SkeletonRows /> : list.error ? <ErrorState title="Junk Could Not Load" onRetry={list.retry} />
			: !hits.length ? <EmptyState title="Junk Is Empty" description="Mail held back as spam or phishing, from any of your mailboxes, shows here." icon={<ShieldWarningIcon size={20} />} />
			: <>
				{rows.picked.length > 0 && <BatchTriageToolbar loadedCount={hits.length} totalCount={list.total} selectedCount={rows.picked.length} selecting={rows.selecting} allowed={bulk}
					onToggleAll={rows.toggleAll} onClear={rows.clear} onAction={rows.runBulk} onMakeRule={rows.makeRule} />}
				<div role="list" aria-label="Junk">{hits.map((hit) => <CrossMailboxRow key={hitKey(hit)} email={hit.email} mailboxId={hit.mailboxId} folderId={Folders.JUNK} showMailbox listFolder={Folders.JUNK}
					keyboardTarget={rows.cursor === hitKey(hit) && opened.conversationId !== conversationIdOf(hit.email)}
					checked={rows.selection.has(hitKey(hit))} onCheck={(range: boolean) => rows.check(hit, range)} />)}</div>
			</>}
		{list.moreError && <ErrorState title="More Junk Could Not Load" onRetry={list.loadMore} />}
		{list.loadingMore && <SkeletonRows count={3} label="Loading more junk" />}
		<MoreRows enabled={list.hasMore && !list.loadingMore && !list.moreError} load={list.loadMore} />
		{rows.dialogs}
	</MailListPage>;
}
