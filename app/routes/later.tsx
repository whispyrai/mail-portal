import { ClockIcon, TrayIcon } from "@phosphor-icons/react";
import { useParams, useSearchParams } from "react-router";
import { CrossMailboxRow, useOpenConversation } from "~/components/global/CrossMailboxRow";
import { useCrossList } from "~/components/global/cross-list";
import { hitKey, useList } from "~/queries/lists";
import { MailListPage, MoreRows } from "~/components/global/MailPage";
import { EmptyState } from "~/components/ui/EmptyState";
import { ErrorState } from "~/components/ui/ErrorState";
import { formatClock, wallTime } from "~/lib/zoned-time";
import { SkeletonRows } from "~/components/ui/SkeletonRows";
import { conversationIdOf, useRun } from "~/queries/conversations";
import { Folders } from "../../shared/folders";

const NONE = new Set<never>();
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
	const run = useRun();
	const rows = list.hits.map((hit) => ({ ...hit, until: hit.email.later_until ?? "" }));
	const opened = useParams();
	const openConversation = useOpenConversation();
	const keys = useCrossList(rows, { bulk: NONE, open: (hit) => openConversation(hit.mailboxId, Folders.SNOOZED, hit.email) });
	return <MailListPage title="Later" description="Conversations you set aside come back to your Inbox at the time you pick.">
		{list.pending ? <SkeletonRows /> : list.error ? <ErrorState title="Later Could Not Load" onRetry={list.retry} />
			: !rows.length ? <EmptyState title="Later Is Clear" description="Mail you set aside returns to your inbox at the time you choose." icon={<ClockIcon size={20} />} />
			: <div role="list" aria-label="Conversations for later">{rows.map((hit) => <CrossMailboxRow key={hitKey(hit)}
				email={hit.email} mailboxId={hit.mailboxId} folderId={Folders.SNOOZED}
				keyboardTarget={keys.cursor === hitKey(hit) && opened.conversationId !== conversationIdOf(hit.email)}
				trailing={<ReturnTime until={hit.until} />}
				menuExtra={[{ key: "clear-later", label: "Bring back now", icon: <TrayIcon size={16} />,
					run: () => run({ command: { kind: "place", place: "inbox" }, rows: [{ mailboxId: hit.mailboxId, row: hit.email }], done: "Back in the Inbox", undone: "Back in Later" }) }]} />)}</div>}
		{list.moreError && <ErrorState title="More Conversations Could Not Load" onRetry={list.loadMore} />}
		{list.loadingMore && <SkeletonRows count={3} label="Loading more conversations" />}
		<MoreRows enabled={list.hasMore && !list.loadingMore && !list.moreError} load={list.loadMore} />
	</MailListPage>;
}
