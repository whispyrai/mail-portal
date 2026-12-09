import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { Navigate, redirect, useParams, useSearchParams, type LoaderFunctionArgs } from "react-router";
import { MailListPage, MoreRows } from "~/components/global/MailPage";
import { asEmail, CrossMailboxRow, useOpenConversation } from "~/components/global/CrossMailboxRow";
import { hitKey, useCrossList, type Hit } from "~/components/global/cross-list";
import BatchTriageToolbar, { type BulkAction } from "~/components/BatchTriageToolbar";
import { ErrorState } from "~/components/ui/ErrorState";
import { SkeletonRows } from "~/components/ui/SkeletonRows";
import { useSteadyOrder } from "~/hooks/useSteadyOrder";
import { handledToday, useRowOverrides } from "~/queries/emails";
import { get } from "~/services/api-request";
import type { mailApi } from "../../shared/mail-api";
import { InboxZero } from "./inbox-zero";
import { EmptyState } from "~/components/ui/EmptyState";
import { useMailboxes } from "~/queries/mailboxes";
import { mailboxPath } from "~/lib/mail-path";
import { ArrowBendUpLeftIcon, TrayIcon, UsersIcon } from "@phosphor-icons/react";

const bulk = new Set<BulkAction>(["archive", "read", "unread", "star", "trash"]);
/** Later asks for a time in one mailbox, so it is offered a row at a time (its menu, or H). */
const keys = new Set<BulkAction>([...bulk, "later"]);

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
	const tab = params.get("tab") === "updates" ? "updates" : params.get("tab") === "needs-reply" ? "needs-reply" : "people";
	const { data: mailboxes } = useMailboxes();
	const mine = mailboxes?.filter((box) => box.mine !== false);
	const single = mine?.length === 1 ? mine[0] : null;
	const cache = useQueryClient();
	const query = useInfiniteQuery({
		enabled: !single,
		queryKey: ["all-inboxes", tab],
		retry: false,
		queryFn: ({ pageParam, signal }) => get<Awaited<ReturnType<typeof mailApi.allInboxes>>>("/api/v1/inbox", {
			params: { ...(tab === "needs-reply" ? { needsReply: "1" } : { category: tab }), ...(pageParam ? { cursor: pageParam } : {}) },
			signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
		}),
		initialPageParam: null as string | null,
		getNextPageParam: (last) => last.nextCursor,
	});
	const override = useRowOverrides();
	const hits = useSteadyOrder((query.data?.pages.flatMap((page) => page.items) ?? []).flatMap((row): Hit[] => {
		const email = override(asEmail(row));
		return email && (tab !== "needs-reply" || email.ai_label === "needs_reply") ? [{ mailboxId: row.mailboxId, email }] : [];
	}), hitKey, tab);
	const openConversation = useOpenConversation();
	const rows = useCrossList(hits, {
		bulk: keys,
		open: (hit) => openConversation(hit.mailboxId, hit.email.folder_id ?? "inbox", hit.email),
		onRefresh: () => void cache.invalidateQueries({ queryKey: ["all-inboxes"] }),
	});
	const counts = query.data?.pages[0]?.counts;
	if (single) return <Navigate to={mailboxPath(mailboxId ?? single.id, folder, conversationId) + (params.size ? `?${params}` : "")} replace />;
	const tabs = [
		{ value: "people", icon: <UsersIcon size={14} />, name: "People", unread: counts?.people.unread },
		{ value: "updates", icon: <TrayIcon size={14} />, name: "Updates", unread: counts?.updates.unread },
		{ value: "needs-reply", icon: <ArrowBendUpLeftIcon size={14} />, name: "Needs Reply", unread: 0 },
	].map(({ value, icon, name, unread }) => ({ value, label: <span className="flex items-center gap-1.5">{icon}{unread ? `${name} · ${unread} unread` : name}</span> }));
	return <MailListPage title="All Inboxes" tabs={tabs} active={tab} onTab={(next) => setParams(next === "people" ? {} : { tab: next })}>
		{!query.data && !query.isError ? <SkeletonRows /> : query.isError && !query.data ? <ErrorState title="All Inboxes Could Not Load" onRetry={() => void query.refetch()} retrying={query.isFetching} /> : !hits.length
			? tab === "people" ? <InboxZero handled={handledToday()} /> : tab === "needs-reply" ? <EmptyState title="Nothing Needs a Reply" description="Mail waiting on your answer shows here, newest first." icon={<ArrowBendUpLeftIcon size={20} />} /> : <EmptyState title="You Are Caught Up" description="Newsletters, receipts, and notifications land here." icon={<TrayIcon size={20} />} />
			: <>
				<BatchTriageToolbar loadedCount={hits.length} totalCount={tab === "needs-reply" ? hits.length : counts?.[tab].conversations ?? hits.length} selectedCount={rows.picked.length} allowed={bulk}
					onToggleAll={rows.toggleAll} onClear={rows.clear} onAction={rows.runBulk} moveTargets={[]} onMove={() => {}} onMakeRule={rows.makeRule} />
				<div role="list" aria-label="All Inboxes conversations">
					{hits.map((hit) => <CrossMailboxRow key={hitKey(hit)} email={hit.email} showMailbox mailboxId={hit.mailboxId} folderId={hit.email.folder_id ?? "inbox"}
						checked={rows.selection.has(hitKey(hit))} onCheck={(range) => rows.check(hit, range)} keyboardTarget={rows.cursor === hitKey(hit) && conversationId !== hit.email.id}
						menuExtra={[rows.similarAction(hit)]} />)}
				</div>
			</>}
		{rows.dialogs}
		{query.isFetchNextPageError && <ErrorState title="More Conversations Could Not Load" onRetry={() => void query.fetchNextPage()} />}
		{query.isFetchingNextPage && <SkeletonRows count={3} label="Loading more conversations" />}
		<MoreRows enabled={query.hasNextPage && !query.isFetching && !query.isFetchNextPageError} load={() => void query.fetchNextPage()} />
	</MailListPage>;
}
