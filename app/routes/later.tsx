import { ClockIcon } from "@phosphor-icons/react";
import BatchTriageToolbar from "~/components/BatchTriageToolbar";
import { actionsFor } from "~/lib/conversation-actions";
import { useParams, useSearchParams } from "react-router";
import { CrossMailboxRow, useOpenConversation } from "~/components/global/CrossMailboxRow";
import { useCrossList } from "~/components/global/cross-list";
import { hitKey, useList } from "~/queries/lists";
import { MailListPage, MoreRows } from "~/components/global/MailPage";
import { EmptyState } from "~/components/ui/EmptyState";
import { ErrorState } from "~/components/ui/ErrorState";
import { formatClock, wallTime } from "~/lib/zoned-time";
import { SkeletonRows } from "~/components/ui/SkeletonRows";
import { conversationIdOf } from "~/queries/conversations";
import { Folders } from "../../shared/folders";

const bulk = new Set(actionsFor("later"));
const returnDay = new Intl.DateTimeFormat("en-US", { weekday: "short", month: "short", day: "numeric", year: "numeric", timeZone: "Africa/Cairo" });
function ReturnTime({ until }: { until: string }) {
	const date = new Date(until);
	const { hour, minute } = wallTime(date);
	return <time dateTime={date.toISOString()} className="grid gap-0.5 text-end">
		<span>Back {returnDay.format(date)}</span>
		<span className="font-medium text-kumo-strong">{formatClock(hour, minute)} Cairo time</span>
	</time>;
}
/** Conversations set aside, soonest back first, across the person's mailboxes; each comes back to the Inbox at its time. */
export default function Later() {
	const list = useList("later", { mailbox: useSearchParams()[0].get("mailbox") });
	const rows = list.hits.map((hit) => ({ ...hit, until: hit.email.later_until ?? "" }));
	const opened = useParams();
	const openConversation = useOpenConversation();
	const keys = useCrossList(rows, { bulk, open: (hit) => openConversation(hit.mailboxId, Folders.LATER, hit.email), loadAll: list.hasMore ? list.loadAll : undefined });
	return <MailListPage title="Later" description="Conversations you set aside come back to your Inbox at the time you pick.">
		{list.pending ? <SkeletonRows /> : list.error ? <ErrorState title="Later Could Not Load" onRetry={list.retry} />
			: !rows.length ? <EmptyState title="Later Is Clear" description="Mail you set aside returns to your Inbox at the time you choose." icon={<ClockIcon size={20} />} />
			: <>
				<BatchTriageToolbar loadedCount={rows.length} totalCount={list.total} selectedCount={keys.picked.length} selecting={keys.selecting} allowed={bulk}
					onToggleAll={keys.toggleAll} onClear={keys.clear} onAction={keys.runBulk} onMakeRule={keys.makeRule} />
				<div role="list" aria-label="Conversations for later">{rows.map((hit) => <CrossMailboxRow key={hitKey(hit)}
					email={hit.email} mailboxId={hit.mailboxId} folderId={Folders.LATER}
					keyboardTarget={keys.cursor === hitKey(hit) && opened.conversationId !== conversationIdOf(hit.email)}
					checked={keys.selection.has(hitKey(hit))} onCheck={(range: boolean) => keys.check(hit, range)}
					trailing={<ReturnTime until={hit.until} />} />)}</div>
			</>}
		{list.moreError && <ErrorState title="More Conversations Could Not Load" onRetry={list.loadMore} />}
		{list.loadingMore && <SkeletonRows count={3} label="Loading more conversations" />}
		<MoreRows enabled={list.hasMore && !list.loadingMore && !list.moreError} load={list.loadMore} />
		{keys.dialogs}
	</MailListPage>;
}
