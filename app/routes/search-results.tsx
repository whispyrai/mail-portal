import { Button } from "@cloudflare/kumo";
import { FileIcon, MagnifyingGlassIcon, XIcon } from "@phosphor-icons/react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useSearchParams } from "react-router";
import { lazy, Suspense } from "react";
import BatchTriageToolbar, { type BulkAction } from "~/components/BatchTriageToolbar";
import { triageTarget, useRowOverrides, useSetConversationRead, useTriage, useUpdateEmail } from "~/queries/emails";
import { useNavigate } from "react-router";
import { CrossMailboxRow } from "~/components/global/CrossMailboxRow";
import { MailListPage, MoreRows } from "~/components/global/MailPage";
import { EmptyState } from "~/components/ui/EmptyState";
import { ErrorState } from "~/components/ui/ErrorState";
import { SkeletonRows } from "~/components/ui/SkeletonRows";
import { searchFilterTokens, searchMailbox } from "~/lib/unified-search";
import { useMailboxes } from "~/queries/mailboxes";
import { buildMailboxAttachmentsQueryOptions } from "~/queries/attachments";
import type { MailboxAttachmentItem } from "~/types";
import { formatBytes } from "~/lib/utils";

const AttachmentPreview = lazy(() => import("~/components/attachments/AttachmentPreview"));
const tabs = [{ label: "Conversations", value: "conversations" }, { label: "Files", value: "files" }];
const pageSize = 25;
const bulkActions = new Set<BulkAction>(["archive", "trash", "read", "unread", "star"]);
const hitKey = (mailboxId: string, id: string) => `${mailboxId}/${id}`;

export default function Search() {
	const navigate = useNavigate();
	const [params, setParams] = useSearchParams();
	const triage = useTriage();
	const update = useUpdateEmail();
	const setRead = useSetConversationRead();
	const override = useRowOverrides();
	const selection = new Set(params.getAll("sel"));
	function select(keys: Set<string>) {
		const next = new URLSearchParams(params);
		next.delete("sel");
		for (const key of keys) next.append("sel", key);
		setParams(next, { replace: true, preventScrollReset: true });
	}
	const q = (params.get("q") ?? "").trim();
	const tab = params.get("tab") === "files" ? "files" : "conversations";
	const selected = params.get("file");
	const mailboxes = useMailboxes();
	const ids = mailboxes.data?.map((box) => box.id) ?? [];
	const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
	const conversations = useInfiniteQuery({
		queryKey: ["unified-search", q, ids],
		enabled: q.length > 0 && mailboxes.isSuccess,
		initialPageParam: 1,
		queryFn: async ({ pageParam }) => {
			const results = await Promise.all(ids.map((id) => searchMailbox(id, q, zone, pageParam, pageSize)));
			return {
				items: results.flatMap((result) => result.items).sort((a, b) => a.rank - b.rank || b.email.date.localeCompare(a.email.date)),
				count: results.reduce((sum, page) => sum + page.totalCount, 0),
				filters: results.find((result) => result.filters)?.filters,
				hasMore: results.some((result) => result.totalCount > pageParam * pageSize),
			};
		},
		getNextPageParam: (last, pages) => last.hasMore ? pages.length + 1 : undefined,
	});
	const files = useInfiniteQuery({
		queryKey: ["search-files", q, ids],
		enabled: q.length > 0 && mailboxes.isSuccess,
		initialPageParam: Object.fromEntries(ids.map((id) => [id, null])) as Record<string, string | null>,
		queryFn: async ({ pageParam, signal }) => {
			const entries = await Promise.all(Object.entries(pageParam).map(async ([id, cursor]) => {
				const options = buildMailboxAttachmentsQueryOptions(id, { q: q.replace(/^filename:/i, "").replace(/^"|"$/g, ""), kind: "", folder: "" });
				const response = await options.queryFn!({ pageParam: { cursor, seenKeys: [], boundary: null }, signal });
				return { id, response };
			}));
			return {
				items: entries.flatMap(({ id, response }) => response.items.map((item) => ({ id, item }))),
				next: Object.fromEntries(entries.flatMap(({ id, response }) => response.nextCursor ? [[id, response.nextCursor]] : [])),
			};
		},
		getNextPageParam: (last) => Object.keys(last.next).length ? last.next : undefined,
	});
	const onePerConversation = new Set<string>();
	const hits = conversations.data?.pages.flatMap((page) => page.items).filter(({ mailboxId, email }) => {
		const id = `${mailboxId}:${email.conversation_id ?? email.thread_id ?? email.id}`;
		if (onePerConversation.has(id)) return false;
		onePerConversation.add(id);
		return true;
	}).flatMap((hit) => {
		const email = override(hit.email);
		return email ? [{ ...hit, email }] : [];
	}) ?? [];
	const picked = hits.filter(({ mailboxId, email }) => selection.has(hitKey(mailboxId, email.id)));
	const makeRule = picked.length && picked.every((hit) => hit.mailboxId === picked[0].mailboxId && hit.email.sender === picked[0].email.sender)
		? () => navigate(`/settings/rules?${new URLSearchParams({ mailbox: picked[0].mailboxId, from: picked[0].email.sender, action: "archive" })}`, { state: { rulePreview: picked.slice(0, 5).map(({ email }) => email.subject), selectionCount: picked.length } })
		: undefined;
	function runBulk(action: BulkAction) {
		const boxes = new Map<string, typeof picked>();
		for (const hit of picked) {
			const rows = boxes.get(hit.mailboxId) ?? [];
			rows.push(hit);
			boxes.set(hit.mailboxId, rows);
		}
		for (const [mailboxId, rows] of boxes) {
			const targets = rows.map(({ email }) => triageTarget(email, email.folder_id ?? "inbox"));
			if (action === "archive" || action === "trash") {
				const movable = targets.filter(({ folderId }) => folderId !== "draft" && folderId !== "outbox" && folderId !== "trash" && (action !== "archive" || !["archive", "sent", "snoozed"].includes(folderId)));
				if (movable.length) void triage({ mailboxId, targets: movable, kind: action, done: action === "archive" ? "Archived" : "Moved to Trash" });
			} else if (action === "star") {
				for (const { email } of rows) update.mutate({ mailboxId, id: email.id, data: { starred: true } });
			} else {
				for (const target of targets) {
					const read = action === "read";
					if (target.conversationId) setRead.mutate({ mailboxId, emailId: target.emailId, conversationId: target.conversationId, folderId: target.folderId, read });
					else update.mutate({ mailboxId, id: target.emailId, data: { read } });
				}
			}
		}
		if (action === "archive" || action === "trash") select(new Set());
	}
	const fileRows = files.data?.pages.flatMap((page) => page.items) ?? [];
	const active = tab === "files" ? files : conversations;
	const activeCount = tab === "files" ? fileRows.length : hits.length;
	const otherCount = tab === "files" ? hits.length : fileRows.length;
	const filters = conversations.data?.pages[0]?.filters;
	const tokens = filters ? searchFilterTokens(filters) : q.match(/(?:[^\s"]+|"[^"]*")+/g) ?? [];
	const chips = tokens.filter((token) => filters || token.includes(":"));
	const changeTab = (next: string) => {
		const nextParams = new URLSearchParams(params);
		if (next === "files") nextParams.set("tab", "files");
		else nextParams.delete("tab");
		nextParams.delete("file");
		nextParams.delete("sel");
		setParams(nextParams);
	};
	const apply = (query: string) => setParams(query ? { q: query, ...(tab === "files" ? { tab } : {}) } : {});
	const pick = (file: string | null) => {
		const next = new URLSearchParams(params);
		if (file) next.set("file", file);
		else next.delete("file");
		setParams(next, { replace: !file });
	};
	const fileKey = (id: string, item: MailboxAttachmentItem) => `${id}/${item.id}`;
	return <MailListPage title="Search" tabs={tabs} active={tab} onTab={changeTab}>
		{q && chips.length > 0 && <div className="flex flex-wrap items-center gap-1.5 border-b border-kumo-line px-4 py-2 md:px-6">
			{chips.map((chip, index) => <Button key={`${chip}:${index}`} variant="secondary" size="sm" onClick={() => apply(tokens.filter((value) => value !== chip).join(" "))} aria-label={`Remove filter ${chip}`}><span dir="auto" className="max-w-44 truncate">{chip}</span><XIcon size={12} /></Button>)}
			<Button variant="ghost" size="sm" onClick={() => apply(filters ? "" : tokens.filter((token) => !chips.includes(token)).join(" "))}>Clear filters</Button>
		</div>}
		{!q ? <EmptyState title="Search Your Mail" description="Try a name, a subject, or a filename." icon={<MagnifyingGlassIcon size={20} />} /> :
			mailboxes.isError ? <ErrorState title="Mailboxes Could Not Load" onRetry={() => void mailboxes.refetch()} /> :
			active.isPending ? <SkeletonRows /> :
			active.isError && !active.data ? <ErrorState title="Search Could Not Load" onRetry={() => void active.refetch()} retrying={active.isFetching} /> :
			!activeCount ? <EmptyState title={`No matching ${tab}`} description={otherCount > 0 ? `Matches are in ${tab === "files" ? "Conversations" : "Files"}.` : undefined} icon={<MagnifyingGlassIcon size={20} />} onClear={chips.length ? () => apply("") : undefined} /> :
			<>
				<p aria-live="polite" className="px-4 py-2 text-sm text-kumo-subtle md:px-6">{activeCount} {activeCount === 1 ? tab.slice(0, -1) : tab} found</p>
				{tab === "conversations" ? <>
					<BatchTriageToolbar loadedCount={hits.length} totalCount={conversations.data?.pages[0]?.count ?? hits.length} selectedCount={picked.length} allowed={bulkActions}
						onToggleAll={() => select(new Set(hits.map(({ mailboxId, email }) => hitKey(mailboxId, email.id))))} onClear={() => select(new Set())} onAction={runBulk}
						moveTargets={[]} onMove={() => {}} onMakeRule={makeRule} />
					<div role="list" aria-label="Matching conversations">
					{hits.map(({ mailboxId, email, reason }) => {
						const key = hitKey(mailboxId, email.id);
						return <CrossMailboxRow key={key} email={email} mailboxId={mailboxId} folderId={email.folder_id ?? "inbox"} checked={selection.has(key)} onCheck={() => {
							const next = new Set(selection);
							if (next.has(key)) next.delete(key);
							else next.add(key);
							select(next);
						}} note={reason && <span dir="auto" className="w-full truncate text-xs text-kumo-subtle">{reason}</span>} />;
					})}
					</div>
				</> : <ul>{fileRows.map(({ id, item }) => {
					const key = fileKey(id, item);
					return <li key={key} className="border-b border-kumo-line">
						<button type="button" className="flex w-full min-w-0 items-center gap-3 px-4 py-2 text-start hover:bg-kumo-tint focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-kumo-ring md:px-6" aria-expanded={selected === key} onClick={() => pick(selected === key ? null : key)}>
							<FileIcon size={19} className="shrink-0 text-kumo-subtle" /><span className="min-w-0 flex-1"><span dir="auto" className="block truncate text-sm font-medium">{item.filename}</span><span dir="auto" className="block truncate text-xs text-kumo-subtle">{item.message.subject}</span></span><span className="shrink-0 text-xs text-kumo-subtle">{formatBytes(item.size)}</span>
						</button>
						{selected === key && <Suspense fallback={<SkeletonRows count={2} />}><AttachmentPreview mailboxId={id} attachment={item} showBack={false} focusHeading onBack={() => pick(null)} /></Suspense>}
					</li>;
				})}</ul>}
			</>}
		{active.isFetchNextPageError && <ErrorState title="More Results Could Not Load" onRetry={() => void active.fetchNextPage()} />}
		{active.isFetchingNextPage && <SkeletonRows count={3} />}
		<MoreRows enabled={active.hasNextPage && !active.isFetching && !active.isFetchNextPageError} load={() => void active.fetchNextPage()} />
	</MailListPage>;
}
