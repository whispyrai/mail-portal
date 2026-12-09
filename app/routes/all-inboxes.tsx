import { useInfiniteQuery } from "@tanstack/react-query";
import { Navigate, redirect, useParams, useSearchParams, type LoaderFunctionArgs } from "react-router";
import { MailListPage, MoreRows } from "~/components/global/MailPage";
import { asEmail, CrossMailboxRow } from "~/components/global/CrossMailboxRow";
import { ErrorState } from "~/components/ui/ErrorState";
import { SkeletonRows } from "~/components/ui/SkeletonRows";
import { handledToday, useRowOverrides } from "~/queries/emails";
import { get } from "~/services/api-request";
import type { mailApi } from "../../shared/mail-api";
import { InboxZero } from "./inbox-zero";
import { EmptyState } from "~/components/ui/EmptyState";
import { useMailboxes } from "~/queries/mailboxes";
import { mailboxPath } from "~/lib/mail-path";
import { TrayIcon } from "@phosphor-icons/react";

const tabs = [{ value: "people", label: "People" }, { value: "updates", label: "Updates" }];

export function loader({ params, request }: LoaderFunctionArgs) {
	if (params.mailboxId && !params.conversationId) {
		return redirect(mailboxPath(params.mailboxId, params.folder) + new URL(request.url).search);
	}
	return null;
}

export default function AllInboxes() {
	const [params, setParams] = useSearchParams();
	const { mailboxId, folder, conversationId } = useParams();
	const tab = params.get("tab") === "updates" ? "updates" : "people";
	const { data: mailboxes } = useMailboxes();
	const single = mailboxes?.length === 1 ? mailboxes[0] : null;
	const query = useInfiniteQuery({
		enabled: !single,
		queryKey: ["all-inboxes", tab],
		retry: false,
		queryFn: ({ pageParam, signal }) => get<Awaited<ReturnType<typeof mailApi.allInboxes>>>("/api/v1/inbox", {
			params: { category: tab, ...(pageParam ? { cursor: pageParam } : {}) },
			signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
		}),
		initialPageParam: null as string | null,
		getNextPageParam: (last) => last.nextCursor,
	});
	const override = useRowOverrides();
	const rows = (query.data?.pages.flatMap((page) => page.items) ?? []).flatMap((row) => {
		const email = override(asEmail(row));
		return email ? [{ row, email }] : [];
	});
	const counts = query.data?.pages[0]?.counts;
	if (single) return <Navigate to={mailboxPath(mailboxId ?? single.id, folder, conversationId) + (params.size ? `?${params}` : "")} replace />;
	return <MailListPage title="All Inboxes" tabs={tabs.map((item) => {
		const unread = counts?.[item.value === "updates" ? "updates" : "people"].unread;
		return { ...item, label: unread ? `${item.label} · ${unread} unread` : item.label };
	})} active={tab} onTab={(next) => setParams(next === "updates" ? { tab: next } : {})}>
		{query.isPending ? <SkeletonRows /> : query.isError && !query.data ? <ErrorState title="All Inboxes Could Not Load" onRetry={() => void query.refetch()} retrying={query.isFetching} /> : !rows.length
			? tab === "people" ? <InboxZero handled={handledToday()} /> : <EmptyState title="You Are Caught Up" description="Newsletters, receipts, and notifications land here." icon={<TrayIcon size={20} />} />
			: <div role="list" aria-label="All Inboxes conversations">
				{rows.map(({ row, email }) => <CrossMailboxRow key={`${row.mailboxId}:${row.conversation_id}`} email={email} showMailbox mailboxId={row.mailboxId} folderId={row.folder_id} />)}
			</div>}
		{query.isFetchNextPageError && <ErrorState title="More Conversations Could Not Load" onRetry={() => void query.fetchNextPage()} />}
		{query.isFetchingNextPage && <SkeletonRows count={3} label="Loading more conversations" />}
		<MoreRows enabled={query.hasNextPage && !query.isFetching && !query.isFetchNextPageError} load={() => void query.fetchNextPage()} />
	</MailListPage>;
}
