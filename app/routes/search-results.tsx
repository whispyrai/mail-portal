import { Button } from "@cloudflare/kumo";
import { FileIcon, MagnifyingGlassIcon, UsersIcon, XIcon } from "@phosphor-icons/react";
import { lazy, Suspense, useState } from "react";
import type { MailboxAttachmentItem } from "~/types";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useSearchParams } from "react-router";
import BatchTriageToolbar, { type BulkAction } from "~/components/BatchTriageToolbar";
import { useRowOverrides } from "~/queries/emails";
import { useNavigate, useParams } from "react-router";
import { CrossMailboxRow, useOpenConversation } from "~/components/global/CrossMailboxRow";
import { hitKey, useCrossList } from "~/components/global/cross-list";
import { useListConversation } from "~/components/global/list-conversation";
import { MailListPage, MoreRows } from "~/components/global/MailPage";
import { EmptyState } from "~/components/ui/EmptyState";
import { Select } from "~/components/ui/Select";
import type { Email } from "~/types";
import { ErrorState } from "~/components/ui/ErrorState";
import { SkeletonRows } from "~/components/ui/SkeletonRows";
import { defaultMailSearchTab, searchFilterTokens, searchMailbox, searchMailboxFiles } from "~/lib/unified-search";
import { useMailboxes } from "~/queries/mailboxes";
import { formatBytes } from "~/lib/utils";
import { AttachmentOpener } from "~/components/attachments/AttachmentPreview";

const AttachmentPreviewDialog = lazy(() => import("~/components/attachments/AttachmentPreviewDialog"));

const tabs = [{ label: "Conversations", value: "conversations" }, { label: "Files", value: "files" }];
const pageSize = 25;
const bulkActions = new Set<BulkAction>(["archive", "trash", "read", "unread"]);

// The operators the search parser reads; "Re:" in a pasted subject is text, not a filter.
const FILTER_TOKEN = /^(?:from|to|subject|filename|in|is|has|after|before):/i;

export default function Search() {
	const navigate = useNavigate();
	const [params, setParams] = useSearchParams();
	const override = useRowOverrides();
	const conversation = useListConversation();
	const opened = useParams();
	const [preview, setPreview] = useState<{ id: string; item: MailboxAttachmentItem } | null>(null);
	const q = (params.get("q") ?? "").trim();
	const explicitTab = params.get("tab");
	const tab = explicitTab === "files" || explicitTab === "conversations" ? explicitTab : defaultMailSearchTab(q);
	const mailboxes = useMailboxes();
	// One mailbox when the person scopes the search to it, else every mailbox they can read.
	const scoped = mailboxes.data?.find((box) => box.id === params.get("mailbox"));
	const ids = scoped ? [scoped.id] : mailboxes.data?.map((box) => box.id) ?? [];
	const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
	const conversations = useInfiniteQuery({
		queryKey: ["unified-search", q, ids],
		enabled: q.length > 0 && mailboxes.isSuccess,
		initialPageParam: 1,
		retry: false,
		queryFn: async ({ pageParam, signal }) => {
			const readSignal = AbortSignal.any([signal, AbortSignal.timeout(8_000)]);
			const results = await Promise.all(ids.map((id) => searchMailbox(id, q, zone, pageParam, pageSize, readSignal)));
			return {
				items: results.flatMap((result) => result.items).sort((a, b) => a.rank - b.rank || b.email.date.localeCompare(a.email.date)),
				total: results.reduce((sum, result) => sum + result.totalCount, 0),
				filters: results.find((result) => result.filters)?.filters,
				hasMore: results.some((result) => result.totalCount > pageParam * pageSize),
			};
		},
		getNextPageParam: (last, pages) => last.hasMore ? pages.length + 1 : undefined,
	});
	const files = useInfiniteQuery({
		queryKey: ["search-files", q, ids],
		enabled: q.length > 0 && mailboxes.isSuccess,
		initialPageParam: 1,
		retry: false,
		queryFn: async ({ pageParam, signal }) => {
			const readSignal = AbortSignal.any([signal, AbortSignal.timeout(8_000)]);
			const results = await Promise.all(ids.map(async (id) => ({ id, result: await searchMailboxFiles(id, q, zone, pageParam, pageSize, readSignal) })));
			return {
				items: results.flatMap(({ id, result }) => result.files.map((item) => ({ id, item }))),
				hasMore: results.some(({ result }) => result.totalCount > pageParam * pageSize),
			};
		},
		getNextPageParam: (last, pages) => last.hasMore ? pages.length + 1 : undefined,
	});
	const onePerConversation = new Set<string>();
	const found = conversations.data?.pages.flatMap((page) => page.items).filter(({ mailboxId, email }) => {
		const id = `${mailboxId}:${email.conversation_id ?? email.thread_id ?? email.id}`;
		if (onePerConversation.has(id)) return false;
		onePerConversation.add(id);
		return true;
	}) ?? [];
	const hits = found.flatMap((hit) => {
		const email = override(hit.email);
		return email ? [{ ...hit, email }] : [];
	});
	// Every match, not only the loaded page; a row just archived or deleted here leaves the count with it.
	const total = Math.max((conversations.data?.pages[0]?.total ?? 0) - (found.length - hits.length), hits.length);
	const openConversation = useOpenConversation();
	const rows = useCrossList(hits, {
		bulk: bulkActions,
		open: (hit) => openConversation(hit.mailboxId, hit.email.folder_id ?? "inbox", hit.email),
		loadAll: conversations.hasNextPage ? async () => {
			for (let page = await conversations.fetchNextPage(); page.hasNextPage && !page.isFetchNextPageError; page = await conversations.fetchNextPage());
		} : undefined,
	});
	const fileRows = files.data?.pages.flatMap((page) => page.items) ?? [];
	const active = tab === "files" ? files : conversations;
	const activeCount = tab === "files" ? fileRows.length : hits.length;
	const otherCount = tab === "files" ? hits.length : fileRows.length;
	const filters = conversations.data?.pages[0]?.filters;
	const tokens = filters ? searchFilterTokens(filters) : q.match(/(?:[^\s"]+|"[^"]*")+/g) ?? [];
	const chips = tokens.filter((token) => filters || FILTER_TOKEN.test(token));
	const changeTab = (next: string) => {
		const nextParams = new URLSearchParams(params);
		if (next === "files" || next === "conversations") nextParams.set("tab", next);
		setParams(nextParams);
	};
	const apply = (query: string) => setParams(query ? { q: query, ...(explicitTab ? { tab: explicitTab } : {}), ...(scoped ? { mailbox: scoped.id } : {}) } : {});
	const scopeTo = (mailboxId: string) => {
		const next = new URLSearchParams(params);
		if (mailboxId) next.set("mailbox", mailboxId);
		else next.delete("mailbox");
		setParams(next);
	};
	const scope = mailboxes.data && mailboxes.data.length > 1 && <Select aria-label="Mailbox to search" size="sm" className="[&_label]:absolute" value={scoped?.id ?? ""} onChange={scopeTo}
		options={[{ value: "", label: "All mailboxes" }, ...mailboxes.data.map((box) => ({ value: box.id, label: box.email }))]} />;
	return <MailListPage title="Search" tabs={tabs} active={tab} onTab={changeTab}>
		{q && chips.length > 0 && <div className="flex flex-wrap items-center gap-1.5 border-b border-kumo-line px-4 py-2 md:px-6">
			{chips.map((chip, index) => <Button key={`${chip}:${index}`} variant="secondary" size="sm" onClick={() => apply(tokens.filter((value) => value !== chip).join(" "))} aria-label={`Remove filter ${chip}`}><span dir="auto" className="max-w-44 truncate">{chip}</span><XIcon size={12} /></Button>)}
			<Button variant="ghost" size="sm" onClick={() => apply(filters ? "" : tokens.filter((token) => !chips.includes(token)).join(" "))}>Clear filters</Button>
		</div>}
		{!q ? <EmptyState title="Search Your Mail" description="Try a name, a subject, or a filename." icon={<MagnifyingGlassIcon size={20} />} /> :
			mailboxes.isError ? <ErrorState title="Mailboxes Could Not Load" onRetry={() => void mailboxes.refetch()} /> :
			active.isError && !active.data ? <ErrorState title="Search Could Not Load" onRetry={() => void active.refetch()} retrying={active.isFetching} /> :
			active.isPending ? <SkeletonRows /> :
			!activeCount ? <EmptyState title={`No matching ${tab}`} description={otherCount > 0 ? `Matches are in ${tab === "files" ? "Conversations" : "Files"}.` : scoped ? `Searched ${scoped.email} only.` : undefined} icon={<MagnifyingGlassIcon size={20} />}
				onClear={chips.length ? () => apply("") : undefined}
				action={scoped && <Button variant="secondary" onClick={() => scopeTo("")}>Search all mailboxes</Button>} /> :
			<>
				{tab === "files" && <div className="flex min-h-10 items-center gap-2 border-b border-kumo-line px-4 py-1 md:px-6">
					<p aria-live="polite" className="text-sm text-kumo-strong">{activeCount} {activeCount === 1 ? "file" : "files"}</p>
					{scope && <div className="ms-auto min-w-0">{scope}</div>}
				</div>}
				{tab === "conversations" ? <>
					<BatchTriageToolbar loadedCount={hits.length} totalCount={total} selectedCount={rows.picked.length} selecting={rows.selecting} allowed={bulkActions}
						onToggleAll={rows.toggleAll} onClear={rows.clear} onAction={rows.runBulk}
						onMakeRule={rows.makeRule} scope={scope} />
					<div role="list" aria-label="Matching conversations">
					{hits.map((hit) => <CrossMailboxRow key={hitKey(hit)} email={hit.email} showMailbox mailboxId={hit.mailboxId} folderId={hit.email.folder_id ?? "inbox"}
						checked={rows.selection.has(hitKey(hit))} onCheck={(range) => rows.check(hit, range)} keyboardTarget={rows.cursor === hitKey(hit) && opened.conversationId !== hit.email.id}
						menuExtra={[rows.similarAction(hit)]} note={hit.reason && <span dir="auto" className="w-full truncate text-xs text-kumo-subtle">{hit.reason}</span>} />)}
					</div>
				</> : <ul>{fileRows.map(({ id, item }) => <li key={`${id}/${item.id}`} className={`flex items-center border-b border-kumo-line ${opened.mailboxId === id && opened.conversationId === item.emailId ? "bg-kumo-tint" : ""}`}>
					<AttachmentOpener mailboxId={id} attachment={item} onPreview={() => setPreview({ id, item })} className="flex w-full min-w-0 items-center gap-3 px-4 py-2 text-start hover:bg-kumo-tint focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-kumo-ring md:px-6">
						<FileIcon size={19} className="shrink-0 text-kumo-subtle" /><span className="min-w-0 flex-1"><span dir="auto" className="block truncate text-sm font-medium">{item.filename}</span><span dir="auto" className="block truncate text-xs text-kumo-subtle">{item.message.subject}</span></span><span className="shrink-0 text-xs text-kumo-subtle">{formatBytes(item.size)}</span>
					</AttachmentOpener>
					<Button variant="ghost" size="sm" className="me-2 shrink-0" onClick={() => conversation.open(id, item.message.folderId, item.emailId)}>Open mail</Button>
				</li>)}</ul>}
				{rows.dialogs}
				{preview && <Suspense><AttachmentPreviewDialog mailboxId={preview.id} attachment={preview.item} onClose={() => setPreview(null)} /></Suspense>}
			</>}
		{active.isFetchNextPageError && <ErrorState title="More Results Could Not Load" onRetry={() => void active.fetchNextPage()} />}
		{active.isFetchingNextPage && <SkeletonRows count={3} />}
		<MoreRows enabled={active.hasNextPage && !active.isFetching && !active.isFetchNextPageError} load={() => void active.fetchNextPage()} />
	</MailListPage>;
}
