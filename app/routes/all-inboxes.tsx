import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { Navigate, redirect, useParams, useSearchParams, type LoaderFunctionArgs } from "react-router";
import { MailListPage, MoreRows } from "~/components/global/MailPage";
import { asEmail, CrossMailboxRow, useOpenConversation } from "~/components/global/CrossMailboxRow";
import { hitKey, useCrossList, type Hit } from "~/components/global/cross-list";
import BatchTriageToolbar, { type BulkAction } from "~/components/BatchTriageToolbar";
import { ErrorState } from "~/components/ui/ErrorState";
import { SkeletonRows } from "~/components/ui/SkeletonRows";
import { isUnread } from "~/components/EmailRow";
import { useSteadyOrder } from "~/hooks/useSteadyOrder";
import { handledToday, useRowOverrides } from "~/queries/emails";
import { useWarmBriefs } from "~/queries/ai";
import { useWaitingList } from "~/queries/waiting";
import { get } from "~/services/api-request";
import type { mailApi } from "../../shared/mail-api";
import type { CrossMailboxRow as Row } from "../../shared/conversation";
import { InboxZero } from "./inbox-zero";
import { EMPTY_TAB, inboxTab, inboxTabs } from "~/components/global/inbox-tabs";
import { useWaitingRow } from "~/components/global/WaitingActions";
import { useMailboxes } from "~/queries/mailboxes";
import { mailboxPath } from "~/lib/mail-path";

const bulk = new Set<BulkAction>(["archive", "read", "unread", "star", "trash"]);
/** Later asks for a time in one mailbox, so it is offered a row at a time (its menu, or H). */
const keys = new Set<BulkAction>([...bulk, "later"]);
const NONE = new Set<never>();

export function loader({ params, request }: LoaderFunctionArgs) {
	if (params.mailboxId && !params.conversationId) {
		return redirect(mailboxPath(params.mailboxId, params.folder) + new URL(request.url).search);
	}
	return null;
}

/** All Inboxes: the person's own mail (their mailbox and the shared ones they belong to), worked like one mailbox. */
export default function AllInboxes() {
	const [params, setParams] = useSearchParams();
	const { mailboxId, folder, conversationId } = useParams();
	const tab = inboxTab(params.get("tab"));
	const waiting = tab === "waiting";
	const { data: mailboxes } = useMailboxes();
	const mine = mailboxes?.filter((box) => box.mine !== false);
	const single = mine?.length === 1 ? mine[0] : null;
	const cache = useQueryClient();
	const query = useInfiniteQuery({
		enabled: !single && !waiting,
		queryKey: ["all-inboxes", tab],
		retry: false,
		queryFn: ({ pageParam, signal }) => get<Awaited<ReturnType<typeof mailApi.allInboxes>>>("/api/v1/inbox", {
			params: { ...(tab === "needs-reply" ? { needsReply: "1" } : { category: tab }), ...(pageParam ? { cursor: pageParam } : {}) },
			signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
		}),
		initialPageParam: null as string | null,
		getNextPageParam: (last) => last.nextCursor,
	});
	const waitingList = useWaitingList(undefined, !single && waiting);
	const list = waiting ? waitingList : query;
	const items: Row[] = (waiting ? waitingList.data : query.data)?.pages.flatMap((page) => page.items) ?? [];
	const override = useRowOverrides();
	// A Waiting on them row is ours and unanswered by its place in the list: it carries no label of its own.
	const hits = useSteadyOrder(items.flatMap((row): Hit[] => {
		const email = override(asEmail(waiting ? { ...row, ai_label: null } : row));
		return email && (tab !== "needs-reply" || email.ai_label === "needs_reply") ? [{ mailboxId: row.mailboxId, email }] : [];
	}), hitKey, tab);
	const waitingRows = new Map(waiting ? items.map((row) => [row.id, row]) : []);
	useWarmBriefs(hits.flatMap(({ mailboxId: box, email }) => email.ai_label === "needs_reply" ? [{ mailboxId: box, conversationId: email.conversation_id ?? email.thread_id ?? email.id, latestMessageId: email.id }] : []));
	const openConversation = useOpenConversation();
	const rows = useCrossList(hits, {
		bulk: waiting ? NONE : keys,
		open: (hit) => openConversation(hit.mailboxId, hit.email.folder_id ?? "inbox", hit.email),
		onRefresh: () => void cache.invalidateQueries({ queryKey: [waiting ? "waiting" : "all-inboxes"] }),
		loadAll: query.hasNextPage && !waiting ? async () => {
			for (let page = await query.fetchNextPage(); page.hasNextPage && !page.isFetchNextPageError; page = await query.fetchNextPage());
		} : undefined,
	});
	const waitingRow = useWaitingRow(Boolean(conversationId));
	// The counts are the server's; a row just archived, read or moved here leaves them with it.
	const loaded = query.data?.pages.flatMap((page) => page.items.map(asEmail)) ?? [];
	const unreadGone = loaded.filter(isUnread).length - hits.filter((hit) => isUnread(hit.email)).length;
	// Waiting on them has no unread mail of its own; the tabs keep the counts the Inbox last gave.
	const served = (query.data ?? cache.getQueryData<typeof query.data>(["all-inboxes", "people"]))?.pages[0]?.counts;
	const counts = served && (tab === "people" || tab === "updates") ? { ...served, [tab]: { conversations: Math.max(served[tab].conversations - (loaded.length - hits.length), hits.length), unread: Math.max(0, served[tab].unread - unreadGone) } } : served;
	if (single) return <Navigate to={mailboxPath(mailboxId ?? single.id, folder, conversationId) + (params.size ? `?${params}` : "")} replace />;
	const tabs = inboxTabs({ people: counts?.people.unread, updates: counts?.updates.unread });
	// Until the mailboxes are known this may be one person's single inbox on its way to its own page: no title yet.
	return <MailListPage title={mine ? "All Inboxes" : ""} tabs={tabs} active={tab} onTab={(next) => setParams(next === "people" ? {} : { tab: next })}>
		{!list.data && !list.isError ? <SkeletonRows /> : list.isError && !list.data ? <ErrorState title="All Inboxes Could Not Load" onRetry={() => void list.refetch()} retrying={list.isFetching} /> : !hits.length
			? tab === "people" ? <InboxZero handled={handledToday()} /> : EMPTY_TAB[tab]
			: <>
				{!waiting && <BatchTriageToolbar loadedCount={hits.length} totalCount={tab === "needs-reply" ? hits.length : counts?.[tab].conversations ?? hits.length} selectedCount={rows.picked.length} selecting={rows.selecting} allowed={bulk}
					onToggleAll={rows.toggleAll} onClear={rows.clear} onAction={rows.runBulk} moveTargets={[]} onMove={() => {}} onMakeRule={rows.makeRule} />}
				<div role="list" aria-label="All Inboxes conversations">
					{hits.map((hit) => {
						const row = waitingRows.get(hit.email.id);
						return <CrossMailboxRow key={hitKey(hit)} email={hit.email} showMailbox mailboxId={hit.mailboxId} folderId={hit.email.folder_id ?? "inbox"}
							keyboardTarget={rows.cursor === hitKey(hit) && conversationId !== hit.email.id} listLabel={tab === "needs-reply" ? "needs_reply" : undefined} listFolder={waiting ? "sent" : undefined}
							{...row ? waitingRow(row, () => openConversation(hit.mailboxId, hit.email.folder_id ?? "sent", hit.email))
								: { checked: rows.selection.has(hitKey(hit)), onCheck: (range: boolean) => rows.check(hit, range), menuExtra: [rows.similarAction(hit)] }} />;
					})}
				</div>
			</>}
		{rows.dialogs}
		{list.isFetchNextPageError && <ErrorState title="More Conversations Could Not Load" onRetry={() => void list.fetchNextPage()} />}
		{list.isFetchingNextPage && <SkeletonRows count={3} label="Loading more conversations" />}
		<MoreRows enabled={list.hasNextPage && !list.isFetching && !list.isFetchNextPageError} load={() => void list.fetchNextPage()} />
	</MailListPage>;
}
