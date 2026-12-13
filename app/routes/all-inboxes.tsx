import { Button, useKumoToastManager } from "@cloudflare/kumo";
import { CaretDownIcon, CheckIcon, XIcon } from "@phosphor-icons/react";
import { useQueryClient } from "@tanstack/react-query";
import { memo, useCallback, useEffect, useState, type ReactNode } from "react";
import { redirect, useParams, useSearchParams, type LoaderFunctionArgs } from "react-router";
import { MailListPage } from "~/components/global/MailPage";
import { CrossMailboxRow, useOpenConversation } from "~/components/global/CrossMailboxRow";
import { useCrossList } from "~/components/global/cross-list";
import BatchTriageToolbar, { type BulkAction } from "~/components/BatchTriageToolbar";
import { ErrorState } from "~/components/ui/ErrorState";
import { SkeletonRows } from "~/components/ui/SkeletonRows";
import { Moment } from "~/components/ui/Moment";
import { Initials } from "~/components/ui/PersonChip";
import { useSteadyOrder } from "~/hooks/useSteadyOrder";
import { handledToday, useRun } from "~/queries/conversations";
import { hitKey, readWholeList, useInboxPages, useList, useSenderLines, type Hit } from "~/queries/lists";
import { failureReason } from "~/components/ui/notice";
import { prefetchConversation } from "~/queries/emails";
import { useIsPhone } from "~/components/ui/Sheet";
import { useWarmBriefs } from "~/queries/ai";
import { formatListDate } from "~/lib/utils";
import { mailboxPath } from "~/lib/mail-path";
import { useWaitingRow } from "~/components/global/WaitingActions";
import { mailApi } from "../../shared/mail-api";
import type { CrossMailboxRow as Row } from "../../shared/conversation";
import type { SenderLine as Line } from "../../shared/lists";
import { Folders } from "../../shared/folders";
import { InboxZero } from "./inbox-zero";

const bulk = new Set<BulkAction>(["archive", "read", "unread", "trash"]);
const keys = new Set<BulkAction>([...bulk, "later"]);

export function loader({ params, request }: LoaderFunctionArgs) {
	if (params.mailboxId && !params.conversationId) {
		const url = new URL(request.url);
		if (!params.folder || params.folder === Folders.INBOX) return redirect(`/inbox?${new URLSearchParams({ mailbox: params.mailboxId })}`);
		return redirect(mailboxPath(params.mailboxId, params.folder) + url.search);
	}
	return null;
}

/**
 * The Inbox: one list over the person's mailboxes (or the one `?mailbox=` names). What they owe whom comes first,
 * then who owes them, then everyone else folded into one line per sender, with first-time cold senders in their own line.
 * Every section is a list of the one list engine: its first page comes with the Inbox, the rest a page at a time.
 */
export default function Inbox() {
	const [params, setParams] = useSearchParams();
	const mailbox = params.get("mailbox");
	const { mailboxId: openMailbox, conversationId } = useParams();
	const cache = useQueryClient();
	// A link straight to a conversation loads it first; the list behind it waits, so the two do not share the first second.
	const [conversationFirst, setConversationFirst] = useState(Boolean(openMailbox && conversationId));
	useEffect(() => {
		if (!openMailbox || !conversationId) return;
		void prefetchConversation(cache, openMailbox, conversationId).finally(() => setConversationFirst(false));
		void import("~/components/EmailPanel");
	}, []);
	const phone = useIsPhone();
	const listHidden = phone && Boolean(conversationId);
	const pages = useInboxPages(mailbox, !listHidden && !conversationFirst);
	const needsList = useList("needs-you", { mailbox, first: pages.data?.["needs-you"] ?? null });
	const waitingList = useList("waiting", { mailbox, first: pages.data?.waiting ?? null });
	const newList = useList("new-senders", { mailbox, first: pages.data?.["new-senders"] ?? null });
	// A row answered from here leaves Needs You once its conversation waits on them; rows keep their places while open.
	const needs = useSteadyOrder(needsList.hits, hitKey, mailbox ?? "");
	const lines = useWarmBriefs(needs.flatMap(({ mailboxId, email }) => email.category === "people" && (email.thread_count ?? 1) > 1 ? [{ mailboxId, conversationId: email.conversation_id ?? email.thread_id ?? email.id, latestMessageId: email.id }] : []));
	const needsRows = needs.map((hit) => {
		const line = !hit.email.brief_line && lines.get(hit.email.conversation_id ?? hit.email.thread_id ?? hit.email.id);
		return line ? { ...hit, email: { ...hit.email, brief_line: line } } : hit;
	});
	// A Waiting on Them row is ours and unanswered by its place in the list.
	const waiting = waitingList.hits.map((hit) => ({ ...hit, email: { ...hit.email, ai_label: null } }));
	const waitingRows = new Map(waitingList.hits.map((hit) => [hitKey(hit), hit.email as unknown as Row]));
	// The rows of the sender lines open now, each reported by its line, so selection and the keyboard reach them.
	const [opened, setOpened] = useState<Record<string, Opened>>({});
	const [openLines, setOpenLines] = useState<ReadonlySet<string>>(new Set());
	const toggleLine = useCallback((key: string) => setOpenLines((current) => {
		const next = new Set(current);
		if (!next.delete(key)) next.add(key);
		return next;
	}), []);
	const report = useCallback((key: string, lineRows: Opened | null) => setOpened((current) => {
		const { [key]: _, ...rest } = current;
		return lineRows ? { ...rest, [key]: lineRows } : rest;
	}), []);
	const [newSendersOpen, setNewSendersOpen] = useState(false);
	const hits = [...needsRows, ...waiting, ...(newSendersOpen ? newList.hits : []), ...Object.values(opened).flatMap((line) => line.hits)];
	const openConversation = useOpenConversation();
	const rows = useCrossList(hits, {
		bulk: keys,
		open: (hit) => openConversation(hit.mailboxId, hit.email.folder_id ?? Folders.INBOX, hit.email),
		onRefresh: () => void cache.invalidateQueries({ queryKey: ["lists"] }),
		sentIsWaiting: true,
	});
	const waitingRow = useWaitingRow(Boolean(conversationId));
	const row = (hit: Hit, extra?: { action?: ReactNode }) => {
		const waitingSource = waitingRows.get(hitKey(hit));
		return <CrossMailboxRow key={hitKey(hit)} email={hit.email} showMailbox={!mailbox} mailboxId={hit.mailboxId} folderId={hit.email.folder_id ?? Folders.INBOX}
			keyboardTarget={rows.cursor === hitKey(hit) && conversationId !== hit.email.id} listFolder={waitingSource ? Folders.SENT : undefined}
			checked={rows.selection.has(hitKey(hit))} onCheck={(range: boolean) => rows.check(hit, range)}
			{...waitingSource ? waitingRow(waitingSource, () => openConversation(hit.mailboxId, hit.email.folder_id ?? Folders.SENT, hit.email))
				: { menuExtra: [rows.similarAction(hit)], ...extra }} />;
	};
	const data = pages.data;
	const senders = useSenderLines(mailbox, data?.senders);
	const senderLines = [...data?.senders.items ?? [], ...senders.data?.pages.flatMap((page) => page.items) ?? []];
	const moreSenders = senders.data ? senders.hasNextPage : Boolean(data?.senders.nextCursor);
	const empty = data && !needs.length && !waiting.length && !newList.hits.length && !senderLines.length;
	const filter = mailbox && <span className="inline-flex items-center gap-1 rounded-full bg-kumo-tint py-0.5 ps-2.5 pe-1 text-sm text-kumo-strong">
		<bdi dir="ltr">{mailbox}</bdi>
		<Button variant="ghost" shape="square" size="xs" icon={<XIcon size={12} />} aria-label="Show every mailbox" onClick={() => setParams({})} />
	</span>;
	return <MailListPage title="Inbox" titleExtra={filter || undefined}>
		{listHidden ? null : !data && !pages.isError ? <SkeletonRows /> : pages.isError && !data ? <ErrorState title="Inbox Could Not Load" onRetry={() => void pages.refetch()} retrying={pages.isFetching} /> : empty
			? <InboxZero handled={handledToday()} />
			: <>
				{rows.picked.length > 0 && <BatchTriageToolbar loadedCount={hits.length} totalCount={hits.length} selectedCount={rows.picked.length} selecting={rows.selecting} allowed={bulk}
					onToggleAll={rows.toggleAll} onClear={rows.clear} onAction={rows.runBulk} onMakeRule={rows.makeRule} />}
				{needs.length > 0 && <Section title="Needs You" count={needsList.total}>
					{needsRows.map((hit) => row(hit))}
					<More list={needsList} shown={needs.length} label="Loading more of Needs You" />
				</Section>}
				{waiting.length > 0 && <Section title="Waiting on Them" count={waitingList.total} quiet>
					{waiting.map((hit) => row(hit))}
					<More list={waitingList} shown={waiting.length} label="Loading more of Waiting on Them" />
				</Section>}
				{(newList.hits.length > 0 || senderLines.length > 0) && <Section title="Everything Else">
					{newList.hits.length > 0 && <NewSenders list={newList} row={row} open={newSendersOpen} onToggle={() => setNewSendersOpen(!newSendersOpen)} onDecided={() => void cache.invalidateQueries({ queryKey: ["lists"] })} />}
					{senderLines.map((line) => {
						const open = openLines.has(line.key);
						const shown = open ? opened[line.key] : undefined;
						return <SenderLine key={line.key} line={line} mailbox={mailbox} open={open} count={shown?.total ?? line.count} gone={Boolean(shown?.gone)} onToggle={toggleLine}>
							{open && <SenderRows line={line} mailbox={mailbox} row={row} onRows={report} />}
						</SenderLine>;
					})}
					{moreSenders && (senders.isFetching ? <SkeletonRows count={3} label="Loading more senders" />
						: senders.isError ? <ErrorState title="More Senders Could Not Load" onRetry={() => void senders.fetchNextPage()} />
						: <div role="listitem"><button type="button" onClick={() => void senders.fetchNextPage()} className="w-full px-3 py-2 text-start text-sm text-kumo-link hover:bg-kumo-tint md:px-4">
							More senders
						</button></div>)}
				</Section>}
			</>}
		{rows.dialogs}
	</MailListPage>;
}

type List = ReturnType<typeof useList>;

/** The rest of a section, a page at a time: how many more it holds, loading in place, or the error with Retry. */
function More({ list, shown, label }: { list: List; shown: number; label: string }) {
	if (!list.hasMore) return null;
	if (list.loadingMore) return <SkeletonRows count={3} label={label} />;
	if (list.moreError) return <ErrorState title="More Conversations Could Not Load" onRetry={list.loadMore} />;
	return <div role="listitem"><button type="button" onClick={list.loadMore} className="w-full px-3 py-2 text-start text-sm text-kumo-link hover:bg-kumo-tint md:px-4">
		{Math.max(list.total - shown, 1)} more
	</button></div>;
}

function Section({ title, count, quiet, children }: { title: string; count?: number; quiet?: boolean; children: ReactNode }) {
	return <section aria-label={title}>
		<h2 className={`flex items-baseline gap-1.5 px-3 pt-3 pb-1 text-xs font-medium md:px-4 ${quiet ? "text-kumo-subtle" : "text-kumo-strong"}`}>
			{title}{count !== undefined && <span className="font-normal text-kumo-subtle tabular-nums">{count}</span>}
		</h2>
		<div role="list" aria-label={title}>{children}</div>
	</section>;
}

type Opened = { hits: Hit[]; total: number; gone: boolean };

/**
 * One sender's line: who, how many, their newest subject and when; Done puts all of it away under one Undo. Closed, it
 * holds no list of its own, so a change elsewhere in the Inbox leaves it alone; opened, its rows come as `children`.
 */
const SenderLine = memo(function SenderLine({ line, mailbox, open, count, gone, onToggle, children }: {
	line: Line; mailbox: string | null; open: boolean; count: number; onToggle(key: string): void; children?: ReactNode;
	/** Opened and found empty (all of it handled): the line goes, its rows staying mounted so it does not come back. */
	gone: boolean;
}) {
	const toast = useKumoToastManager();
	const [finishing, setFinishing] = useState(false);
	const run = useRun();
	// Every conversation of the line, read to its end, goes Done together.
	const done = async () => {
		setFinishing(true);
		try {
			const all = await readWholeList("everything-else", { mailbox, group: line.key });
			run({
				command: { kind: "place", place: "done" },
				rows: all.map((hit) => ({ mailboxId: hit.mailboxId, row: hit.email })),
				done: `Done: ${all.length} from ${line.name}`,
				undone: "Back in the Inbox",
			});
		} catch (error) {
			toast.add({ title: "Couldn’t mark the conversations Done", description: failureReason(error), variant: "error" });
		} finally {
			setFinishing(false);
		}
	};
	return <div role="listitem" hidden={gone} className="border-b border-kumo-line">
		<div className="group flex min-w-0 items-center gap-2.5 py-1.5 ps-2 pe-1 hover:bg-kumo-tint @xl:ps-3">
			<button type="button" aria-expanded={open} onClick={() => onToggle(line.key)} className="flex min-w-0 flex-1 items-center gap-2.5 text-start text-sm focus-visible:outline-2 focus-visible:outline-kumo-ring">
				<Initials name={line.name} className={line.unread ? "bg-kumo-brand/15 text-kumo-brand" : undefined} />
				{/* The latest subject: beside the name where there is room, under it on a phone. */}
				<span className="flex min-w-0 flex-1 flex-col sm:flex-row sm:items-center sm:gap-2.5">
					<span className="flex min-w-0 items-center gap-2.5 sm:max-w-[45%] sm:shrink-0">
						<span dir="auto" className={`min-w-0 truncate ${line.unread ? "font-semibold text-kumo-default" : "text-kumo-strong"}`}>{line.name}</span>
						<span className="shrink-0 text-xs text-kumo-subtle tabular-nums">· {count}</span>
					</span>
					{line.subject && <span dir="auto" className="min-w-0 truncate text-kumo-subtle sm:flex-1">{line.subject}</span>}
				</span>
				<CaretDownIcon size={12} aria-hidden="true" className={`ms-auto shrink-0 text-kumo-subtle transition-transform ${open ? "rotate-180" : ""}`} />
			</button>
			<Moment passive date={new Date(line.at)} short={formatListDate(line.at)} className="shrink-0 text-xs text-kumo-subtle" />
			<Button variant="ghost" size="sm" icon={<CheckIcon size={14} />} loading={finishing} onClick={() => void done()} aria-label={`Done with ${count} from ${line.name}`}>Done</Button>
		</div>
		{children}
	</div>;
});

/** An open sender line's conversations, through the one list engine; it reports them so selection and keys reach them. */
function SenderRows({ line, mailbox, row, onRows }: { line: Line; mailbox: string | null; row(hit: Hit): ReactNode; onRows(key: string, rows: Opened | null): void }) {
	const list = useList("everything-else", { mailbox, group: line.key });
	const shown = list.hits.map(hitKey).join("\n");
	const gone = !list.pending && !list.hits.length && !list.hasMore;
	useEffect(() => {
		onRows(line.key, list.pending ? null : { hits: list.hits, total: list.total, gone });
	}, [shown, list.total, list.pending, gone]);
	useEffect(() => () => onRows(line.key, null), []);
	if (list.pending) return <SkeletonRows count={Math.min(line.count, 3)} label={`Loading mail from ${line.name}`} />;
	if (list.error) return <ErrorState title="Mail Could Not Load" onRetry={list.retry} />;
	return <div role="list" aria-label={`Mail from ${line.name}`} className="border-t border-kumo-line ps-4">
		{list.hits.map((hit) => row(hit))}
		<More list={list} shown={list.hits.length} label={`Loading more mail from ${line.name}`} />
	</div>;
}

/**
 * First-time cold senders, folded into one line until opened. Allow sends a sender to Needs You for good, Block sends
 * them to Junk for good; both offer Undo.
 */
function NewSenders({ list, row, open, onToggle, onDecided }: { list: List; row(hit: Hit, extra?: { action?: ReactNode }): ReactNode; open: boolean; onToggle(): void; onDecided(): void }) {
	const [decided, setDecided] = useState<ReadonlySet<string>>(new Set());
	const toast = useKumoToastManager();
	const shown = list.hits.filter((hit) => !decided.has(hit.email.sender.toLowerCase()));
	// The line names every new sender, so it reads them all (there are few).
	useEffect(() => { if (list.hasMore && !list.loadingMore) list.loadMore(); }, [list.hasMore, list.loadingMore]);
	if (!shown.length) return null;
	const names = [...new Map(shown.map((hit) => [hit.email.sender.toLowerCase(), hit.email.sender_name || hit.email.sender])).values()];
	const decide = async (hit: Hit, decision: "allowed" | "blocked") => {
		const address = hit.email.sender.toLowerCase();
		const name = hit.email.sender_name || hit.email.sender;
		const batch = crypto.randomUUID();
		setDecided((current) => new Set([...current, address]));
		try {
			await mailApi.decideSender({ address, decision, batch });
			onDecided();
			const id = toast.add({
				title: decision === "allowed" ? `${name} goes to Needs You` : `${name} goes to Junk`,
				actions: [{
					children: "Undo", variant: "secondary" as const, size: "sm" as const,
					onClick: () => {
						toast.close(id);
						setDecided((current) => new Set([...current].filter((each) => each !== address)));
						void mailApi.decideSender({ address, decision: null, batch }).then(onDecided);
					},
				}],
			});
		} catch (error) {
			setDecided((current) => new Set([...current].filter((each) => each !== address)));
			toast.add({ title: "Could not save that", description: error instanceof Error ? error.message : undefined, variant: "error" });
		}
	};
	return <div role="listitem" className="border-b border-kumo-line">
		<button type="button" aria-expanded={open} onClick={onToggle} className="flex w-full min-w-0 items-center gap-2.5 py-2 ps-2 pe-3 text-start text-sm hover:bg-kumo-tint @xl:ps-3">
			<span className="shrink-0 font-medium text-kumo-default">New Senders</span>
			<span className="shrink-0 text-xs text-kumo-subtle tabular-nums">· {names.length}</span>
			<span dir="auto" className="min-w-0 flex-1 truncate text-kumo-subtle">{names.join(", ")}</span>
			<CaretDownIcon size={12} aria-hidden="true" className={`shrink-0 text-kumo-subtle transition-transform ${open ? "rotate-180" : ""}`} />
		</button>
		{open && <div className="border-t border-kumo-line ps-4">
			<p className="px-3 py-1.5 text-xs text-kumo-subtle">People writing for the first time to offer something. Allow keeps them in Needs You; Block sends them to Junk.</p>
			<div role="list" aria-label="New Senders">{shown.map((hit) => row(hit, {
				action: <span className="flex shrink-0 gap-1">
					<Button size="xs" variant="secondary" onClick={() => void decide(hit, "allowed")}>Allow</Button>
					<Button size="xs" variant="ghost" onClick={() => void decide(hit, "blocked")}>Block</Button>
				</span>,
			}))}
			</div>
		</div>}
	</div>;
}
