import { Button, useKumoToastManager } from "@cloudflare/kumo";
import { CaretDownIcon, CheckIcon, XIcon } from "@phosphor-icons/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState, type ReactNode } from "react";
import { redirect, useParams, useSearchParams, type LoaderFunctionArgs } from "react-router";
import { MailListPage } from "~/components/global/MailPage";
import { asEmail, CrossMailboxRow, useOpenConversation } from "~/components/global/CrossMailboxRow";
import { hitKey, useCrossList, type Hit } from "~/components/global/cross-list";
import BatchTriageToolbar, { type BulkAction } from "~/components/BatchTriageToolbar";
import { ErrorState } from "~/components/ui/ErrorState";
import { SkeletonRows } from "~/components/ui/SkeletonRows";
import { Moment } from "~/components/ui/Moment";
import { Initials } from "~/components/ui/PersonChip";
import { useSteadyOrder } from "~/hooks/useSteadyOrder";
import { conversationIdOf, handledToday, useConversationState, useRun, type Target } from "~/queries/conversations";
import { prefetchConversation } from "~/queries/emails";
import { useIsPhone } from "~/components/ui/Sheet";
import { useWarmBriefs } from "~/queries/ai";
import { get } from "~/services/api-request";
import { formatListDate } from "~/lib/utils";
import { mailboxPath } from "~/lib/mail-path";
import { useWaitingRow } from "~/components/global/WaitingActions";
import { mailApi } from "../../shared/mail-api";
import type { CrossMailboxRow as Row, InboxBundle, InboxSections } from "../../shared/conversation";
import { Folders } from "../../shared/folders";
import type { Email } from "~/types";
import { InboxZero } from "./inbox-zero";

const bulk = new Set<BulkAction>(["archive", "read", "unread", "trash"]);
/** Whether a row's conversation is in the Inbox as this tab knows it (a row read before it had a state stays). */
const inInbox = (row: Target) => !row.place || row.place === "inbox";
const keys = new Set<BulkAction>([...bulk, "later"]);
/** Everything else shows this many sender lines before "more senders". */
const SENDER_LINES = 12;
/** Needs You draws this many conversations before "more": one triage redraws every row on screen. */
const NEEDS_ROWS = 25;
/** Waiting on Them draws this many before "more", so Everything Else stays in reach. */
const WAITING_ROWS = 10;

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
 */
export default function Inbox() {
	const [params, setParams] = useSearchParams();
	const mailbox = params.get("mailbox");
	const { mailboxId: openMailbox, conversationId } = useParams();
	const cache = useQueryClient();
	// A link straight to a conversation loads it with the page; on a phone the list behind it waits until it is shown.
	// The list behind it waits for the conversation, so the two do not share the first second.
	const [conversationFirst, setConversationFirst] = useState(Boolean(openMailbox && conversationId));
	useEffect(() => {
		if (!openMailbox || !conversationId) return;
		void prefetchConversation(cache, openMailbox, conversationId).finally(() => setConversationFirst(false));
		void import("~/components/EmailPanel");
	}, []);
	const phone = useIsPhone();
	const listHidden = phone && Boolean(conversationId);
	const query = useQuery({
		queryKey: ["all-inboxes", mailbox],
		enabled: !listHidden && !conversationFirst,
		retry: false,
		queryFn: ({ signal }) => get<InboxSections>("/api/v1/inbox", {
			params: mailbox ? { mailbox } : {},
			signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
		}),
	});
	const drawn = useConversationState();
	/** Rows drawn with their conversation's state as this tab knows it, kept while that state still puts them in the section. */
	const visible = (rows: Row[] = [], keep: (email: Email) => boolean) => rows.flatMap((row): Hit[] => {
		const email = drawn(row.mailboxId, asEmail(row));
		return keep(email) ? [{ mailboxId: row.mailboxId, email }] : [];
	});
	// A conversation answered from here leaves Needs You once the mailbox says it waits on them.
	const steady = useSteadyOrder(visible(query.data?.needsYou, (email) => inInbox(email) && email.owed !== "them"), hitKey, mailbox ?? "");
	const lines = useWarmBriefs(steady.flatMap(({ mailboxId, email }) => email.category === "people" && (email.thread_count ?? 1) > 1 ? [{ mailboxId, conversationId: email.conversation_id ?? email.thread_id ?? email.id, latestMessageId: email.id }] : []));
	const [allNeeds, setAllNeeds] = useState(false);
	const needs = (allNeeds ? steady : steady.slice(0, NEEDS_ROWS)).map((hit) => {
		const line = !hit.email.brief_line && lines.get(hit.email.conversation_id ?? hit.email.thread_id ?? hit.email.id);
		return line ? { ...hit, email: { ...hit.email, brief_line: line } } : hit;
	});
	// Waiting on Them past the rows the Inbox brought, read only once asked for and refreshed with the Inbox.
	const [allWaiting, setAllWaiting] = useState(false);
	const waitingNext = query.data?.waitingNext ?? null;
	const restOfWaiting = useQuery({
		queryKey: ["waiting", mailbox ?? "all", waitingNext],
		enabled: allWaiting && Boolean(waitingNext),
		queryFn: async ({ signal }) => {
			const rows: Row[] = [];
			for (let cursor = waitingNext; cursor;) {
				const page = await get<{ items: Row[]; nextCursor: string | null }>(mailbox ? `/api/v1/mailboxes/${encodeURIComponent(mailbox)}/waiting` : "/api/v1/waiting", { params: { cursor, limit: "99" }, signal });
				rows.push(...page.items);
				cursor = page.nextCursor;
			}
			return rows;
		},
	});
	// A Waiting on them row is ours and unanswered by its place in the list.
	const waitingItems = [...query.data?.waiting ?? [], ...(allWaiting ? restOfWaiting.data ?? [] : [])];
	const waitingAll = visible(waitingItems.map((row) => ({ ...row, ai_label: null })), (email) => inInbox(email) && email.owed !== "us");
	const waiting = allWaiting ? waitingAll : waitingAll.slice(0, WAITING_ROWS);
	const waitingTotal = Math.max(query.data?.waitingTotal ?? 0, waitingAll.length);
	// What the person opened in the list (more rows, more senders, New Senders) stays open when they come Back to it.
	const [allSenders, setAllSenders] = useState(false);
	const [newSendersOpen, setNewSendersOpen] = useState(false);
	const waitingRows = new Map(waitingItems.map((row) => [row.id, row]));
	// An opened sender line shows the rows it still holds, each as its conversation's state now has it.
	const [loadedLines, setOpened] = useState<Record<string, Hit[]>>({});
	const opened = Object.fromEntries((query.data?.bundles ?? []).flatMap((bundle) => {
		const hits = loadedLines[bundle.key];
		if (!hits) return [];
		const held = new Set(bundle.items.map((item) => `${item.mailboxId}\n${item.conversationId}`));
		return [[bundle.key, hits.flatMap((hit) => {
			const email = drawn(hit.mailboxId, hit.email);
			return held.has(`${hit.mailboxId}\n${conversationIdOf(email)}`) && inInbox(email) ? [{ ...hit, email }] : [];
		})]];
	}));
	const expanded = Object.values(opened).flat();
	const hits = [...needs, ...waiting, ...expanded];
	const openConversation = useOpenConversation();
	const rows = useCrossList(hits, {
		bulk: keys,
		open: (hit) => openConversation(hit.mailboxId, hit.email.folder_id ?? Folders.INBOX, hit.email),
		onRefresh: () => void cache.invalidateQueries({ queryKey: ["all-inboxes"] }),
		sentIsWaiting: true,
	});
	const waitingRow = useWaitingRow(Boolean(conversationId));
	const row = (hit: Hit, extra?: { action?: ReactNode }) => {
		const waitingSource = waitingRows.get(hit.email.id);
		return <CrossMailboxRow key={hitKey(hit)} email={hit.email} showMailbox={!mailbox} mailboxId={hit.mailboxId} folderId={hit.email.folder_id ?? Folders.INBOX}
			keyboardTarget={rows.cursor === hitKey(hit) && conversationId !== hit.email.id} listFolder={waitingSource ? Folders.SENT : undefined}
			checked={rows.selection.has(hitKey(hit))} onCheck={(range: boolean) => rows.check(hit, range)}
			{...waitingSource ? waitingRow(waitingSource, () => openConversation(hit.mailboxId, hit.email.folder_id ?? Folders.SENT, hit.email))
				: { menuExtra: [rows.similarAction(hit)], ...extra }} />;
	};
	const data = query.data;
	const empty = data && !needs.length && !waiting.length && !data.newSenders.length && !data.bundles.length;
	const filter = mailbox && <span className="inline-flex items-center gap-1 rounded-full bg-kumo-tint py-0.5 ps-2.5 pe-1 text-sm text-kumo-strong">
		<bdi dir="ltr">{mailbox}</bdi>
		<Button variant="ghost" shape="square" size="xs" icon={<XIcon size={12} />} aria-label="Show every mailbox" onClick={() => setParams({})} />
	</span>;
	return <MailListPage title="Inbox" titleExtra={filter || undefined}>
		{listHidden ? null : !data && !query.isError ? <SkeletonRows /> : query.isError && !data ? <ErrorState title="Inbox Could Not Load" onRetry={() => void query.refetch()} retrying={query.isFetching} /> : empty
			? <InboxZero handled={handledToday()} />
			: <>
				{rows.picked.length > 0 && <BatchTriageToolbar loadedCount={hits.length} totalCount={hits.length} selectedCount={rows.picked.length} selecting={rows.selecting} allowed={bulk}
					onToggleAll={rows.toggleAll} onClear={rows.clear} onAction={rows.runBulk} onMakeRule={rows.makeRule} />}
				{needs.length > 0 && <Section title="Needs You" count={steady.length}>
					{needs.map((hit) => row(hit))}
					{steady.length > needs.length && <div role="listitem"><button type="button" onClick={() => setAllNeeds(true)} className="w-full px-3 py-2 text-start text-sm text-kumo-link hover:bg-kumo-tint md:px-4">
						{steady.length - needs.length} more
					</button></div>}
				</Section>}
				{waiting.length > 0 && <Section title="Waiting on Them" count={waitingTotal} quiet>
					{waiting.map((hit) => row(hit))}
					{waitingTotal > waiting.length && (allWaiting && restOfWaiting.isFetching ? <SkeletonRows count={3} label="Loading more of Waiting on Them" />
						: allWaiting && restOfWaiting.isError ? <ErrorState title="More Conversations Could Not Load" onRetry={() => void restOfWaiting.refetch()} retrying={restOfWaiting.isFetching} />
						: <div role="listitem"><button type="button" onClick={() => setAllWaiting(true)} className="w-full px-3 py-2 text-start text-sm text-kumo-link hover:bg-kumo-tint md:px-4">
							{waitingTotal - waiting.length} more
						</button></div>)}
				</Section>}
				{data && (data.newSenders.length > 0 || data.bundles.length > 0) && <Section title="Everything Else">
					{data.newSenders.length > 0 && <NewSenders rows={visible(data.newSenders, inInbox)} row={row} open={newSendersOpen} onToggle={() => setNewSendersOpen(!newSendersOpen)} onDecided={() => void cache.invalidateQueries({ queryKey: ["all-inboxes"] })} />}
					<SenderLines bundles={data.bundles} all={allSenders} onAll={() => setAllSenders(true)} opened={opened} onOpen={(key, hits) => setOpened((current) => {
						const { [key]: open, ...rest } = current;
						return open ? rest : { ...current, [key]: hits };
					})} row={row} />
				</Section>}
			</>}
		{rows.dialogs}
	</MailListPage>;
}

function Section({ title, count, quiet, children }: { title: string; count?: number; quiet?: boolean; children: ReactNode }) {
	return <section aria-label={title}>
		<h2 className={`flex items-baseline gap-1.5 px-3 pt-3 pb-1 text-xs font-medium md:px-4 ${quiet ? "text-kumo-subtle" : "text-kumo-strong"}`}>
			{title}{count !== undefined && <span className="font-normal text-kumo-subtle tabular-nums">{count}</span>}
		</h2>
		<div role="list" aria-label={title}>{children}</div>
	</section>;
}

/**
 * One line per sender: who, how many, their newest subject and when; Done puts all of it away under one Undo. A line
 * holds the conversations its conversation state still puts in the Inbox, and goes when none are left.
 */
function SenderLines({ bundles, all, onAll, opened, onOpen, row }: {
	bundles: InboxBundle[];
	all: boolean;
	onAll(): void;
	opened: Record<string, Hit[]>;
	onOpen(key: string, hits: Hit[]): void;
	row(hit: Hit): ReactNode;
}) {
	const run = useRun();
	const drawn = useConversationState();
	const shown = bundles.flatMap((bundle) => {
		const rows = bundle.items.flatMap((item) => {
			const listed: Target = { id: item.emailId, conversation_id: item.conversationId, place: "inbox", owed: item.owed, read: item.read, state_seq: item.seq };
			const now = drawn(item.mailboxId, listed);
			return inInbox(now) ? [{ mailboxId: item.mailboxId, row: now, item }] : [];
		});
		return rows.length ? [{ ...bundle, items: rows.map(({ item }) => item), unread: rows.filter(({ row }) => !row.read).length, rows }] : [];
	});
	const done = (bundle: (typeof shown)[number]) => run({
		command: { kind: "place", place: "done" },
		rows: bundle.rows,
		done: `Done: ${bundle.rows.length} from ${bundle.name}`,
		undone: "Back in the Inbox",
	});
	return <>
		{(all ? shown : shown.slice(0, SENDER_LINES)).map((bundle) => <SenderLine key={bundle.key} bundle={bundle} open={opened[bundle.key]} onOpen={(hits) => onOpen(bundle.key, hits)} onDone={() => done(bundle)} row={row} />)}
		{!all && shown.length > SENDER_LINES && <div role="listitem"><button type="button" onClick={onAll} className="w-full px-3 py-2 text-start text-sm text-kumo-link hover:bg-kumo-tint md:px-4">
			{shown.length - SENDER_LINES} more senders
		</button></div>}
	</>;
}

/** The rows a request may ask for at once. */
const ROWS_PER_REQUEST = 100;

/** Every conversation under a sender line, so selecting from it reaches all of them, not the first page. */
async function bundleRows(items: InboxBundle["items"]): Promise<Hit[]> {
	const pages = await Promise.all(Array.from({ length: Math.ceil(items.length / ROWS_PER_REQUEST) }, (_, page) => mailApi.inboxRows(items.slice(page * ROWS_PER_REQUEST, (page + 1) * ROWS_PER_REQUEST))));
	return pages.flatMap((page) => page.items).map((row) => ({ mailboxId: row.mailboxId, email: asEmail(row) }));
}

function SenderLine({ bundle, open, onOpen, onDone, row }: { bundle: InboxBundle; open?: Hit[]; onOpen(hits: Hit[]): void; onDone(): void; row(hit: Hit): ReactNode }) {
	const [loading, setLoading] = useState(false);
	const toggle = async () => {
		if (open) return onOpen([]);
		setLoading(true);
		try { onOpen(await bundleRows(bundle.items)); } finally { setLoading(false); }
	};
	return <div role="listitem" className="border-b border-kumo-line">
		<div className="group flex min-w-0 items-center gap-2.5 py-1.5 ps-2 pe-1 hover:bg-kumo-tint @xl:ps-3">
			<button type="button" aria-expanded={Boolean(open)} onClick={() => void toggle()} className="flex min-w-0 flex-1 items-center gap-2.5 text-start text-sm focus-visible:outline-2 focus-visible:outline-kumo-ring">
				<Initials name={bundle.name} className={bundle.unread ? "bg-kumo-brand/15 text-kumo-brand" : undefined} />
				{/* The latest subject: beside the name where there is room, under it on a phone. */}
				<span className="flex min-w-0 flex-1 flex-col sm:flex-row sm:items-center sm:gap-2.5">
					<span className="flex min-w-0 items-center gap-2.5 sm:max-w-[45%] sm:shrink-0">
						<span dir="auto" className={`min-w-0 truncate ${bundle.unread ? "font-semibold text-kumo-default" : "text-kumo-strong"}`}>{bundle.name}</span>
						<span className="shrink-0 text-xs text-kumo-subtle tabular-nums">· {bundle.items.length}</span>
					</span>
					{bundle.subject && <span dir="auto" className="min-w-0 truncate text-kumo-subtle sm:flex-1">{bundle.subject}</span>}
				</span>
				<CaretDownIcon size={12} aria-hidden="true" className={`ms-auto shrink-0 text-kumo-subtle transition-transform ${open ? "rotate-180" : ""}`} />
			</button>
			<Moment passive date={new Date(bundle.latest_at)} short={formatListDate(bundle.latest_at)} className="shrink-0 text-xs text-kumo-subtle" />
			<Button variant="ghost" size="sm" icon={<CheckIcon size={14} />} onClick={onDone} aria-label={`Done with ${bundle.items.length} from ${bundle.name}`}>Done</Button>
		</div>
		{loading && <SkeletonRows count={Math.min(bundle.items.length, 3)} label={`Loading mail from ${bundle.name}`} />}
		{open && <div role="list" aria-label={`Mail from ${bundle.name}`} className="border-t border-kumo-line ps-4">{open.map((hit) => row(hit))}</div>}
	</div>;
}

/**
 * First-time cold senders, folded into one line until opened. Allow sends a sender to Needs You for good, Block sends
 * them to Junk for good; both offer Undo.
 */
function NewSenders({ rows, row, open, onToggle, onDecided }: { rows: Hit[]; row(hit: Hit, extra?: { action?: ReactNode }): ReactNode; open: boolean; onToggle(): void; onDecided(): void }) {
	const [decided, setDecided] = useState<ReadonlySet<string>>(new Set());
	const toast = useKumoToastManager();
	const shown = rows.filter((hit) => !decided.has(hit.email.sender.toLowerCase()));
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
			}))}</div>
		</div>}
	</div>;
}

