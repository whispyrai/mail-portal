import { ClockIcon, TrayIcon } from "@phosphor-icons/react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useParams } from "react-router";
import { CrossMailboxRow, useOpenConversation } from "~/components/global/CrossMailboxRow";
import { hitKey, useCrossList } from "~/components/global/cross-list";
import { MailListPage, MoreRows } from "~/components/global/MailPage";
import { EmptyState } from "~/components/ui/EmptyState";
import { ErrorState } from "~/components/ui/ErrorState";
import { formatClock, wallTime } from "~/lib/zoned-time";
import { SkeletonRows } from "~/components/ui/SkeletonRows";
import { conversationIdOf, inList, useConversationState, useRun } from "~/queries/conversations";
import { get } from "~/services/api-request";
import type { Email } from "~/types";
import type { LaterItem } from "../../shared/conversation";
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
type Page = { items: LaterItem[]; nextCursor: string | null };

/** A Later item as a row: its newest message, with the conversation's state as Later read it. */
const asRow = (item: LaterItem): Email => ({
	id: item.latestEmailId, conversation_id: item.conversationId, folder_id: item.kind, sender: item.sender ?? "", sender_name: item.senderName,
	subject: item.subject ?? "", snippet: item.snippet, date: item.date ?? "", recipient: "",
	place: "later", owed: item.owed, read: item.read, later_until: item.until, state_seq: item.stateSeq,
});

/** Conversations set aside, soonest back first, across the person's mailboxes; each comes back to the Inbox at its time. */
export default function Later() {
	const query = useInfiniteQuery({
		queryKey: ["later"],
		retry: false,
		queryFn: ({ pageParam, signal }) => get<Page>("/api/v1/later", {
			params: pageParam ? { cursor: pageParam } : undefined,
			signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
		}),
		initialPageParam: null as string | null,
		getNextPageParam: (last) => last.nextCursor,
	});
	const run = useRun();
	const drawn = useConversationState();
	const rows = (query.data?.pages.flatMap((page) => page.items) ?? []).flatMap((item) => {
		const email = drawn(item.mailboxId, asRow(item));
		return inList(Folders.SNOOZED, email) ? [{ mailboxId: item.mailboxId, email, until: email.later_until ?? item.until }] : [];
	});
	const opened = useParams();
	const openConversation = useOpenConversation();
	const keys = useCrossList(rows, { bulk: NONE, open: (hit) => openConversation(hit.mailboxId, Folders.SNOOZED, hit.email) });
	return <MailListPage title="Later" description="Conversations you set aside come back to your Inbox at the time you pick.">
		{query.isPending ? <SkeletonRows /> : query.isError && !query.data ? <ErrorState title="Later Could Not Load" onRetry={() => void query.refetch()} retrying={query.isFetching} />
			: !rows.length ? <EmptyState title="Later Is Clear" description="Mail you set aside returns to your inbox at the time you choose." icon={<ClockIcon size={20} />} />
			: <div role="list" aria-label="Conversations for later">{rows.map((hit) => <CrossMailboxRow key={hitKey(hit)}
				email={hit.email} mailboxId={hit.mailboxId} folderId={Folders.SNOOZED}
				keyboardTarget={keys.cursor === hitKey(hit) && opened.conversationId !== conversationIdOf(hit.email)}
				trailing={<ReturnTime until={hit.until} />}
				menuExtra={[{ key: "clear-later", label: "Bring back now", icon: <TrayIcon size={16} />,
					run: () => run({ command: { kind: "place", place: "inbox" }, rows: [{ mailboxId: hit.mailboxId, row: hit.email }], done: "Back in the Inbox", undone: "Back in Later" }) }]} />)}</div>}
		{query.isFetchNextPageError && <ErrorState title="More Conversations Could Not Load" onRetry={() => void query.fetchNextPage()} />}
		{query.isFetchingNextPage && <SkeletonRows count={3} label="Loading more conversations" />}
		<MoreRows enabled={query.hasNextPage && !query.isFetching && !query.isFetchNextPageError} load={() => void query.fetchNextPage()} />
	</MailListPage>;
}
