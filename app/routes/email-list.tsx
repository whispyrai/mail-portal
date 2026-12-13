import { mailboxPath } from "~/lib/mail-path";
import { Button, useKumoToastManager } from "@cloudflare/kumo";
import {
	CheckIcon,
	EnvelopeSimpleIcon,
	FileIcon,
	PaperPlaneTiltIcon,
	ShieldWarningIcon,
	TrashIcon,
	UsersIcon,
} from "@phosphor-icons/react";
import { useQueryClient } from "@tanstack/react-query";
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Link, redirect, useLocation, useNavigate, useParams, useSearchParams, type LoaderFunctionArgs } from "react-router";
import { Folders, getFolderDisplayName } from "shared/folders";
import BatchTriageToolbar, { type BulkAction } from "~/components/BatchTriageToolbar";
import { StableFolderRow as EmailRow, isUnread } from "~/components/EmailRow";
import CampaignPanel, { CampaignRowStatus } from "~/components/CampaignPanel";
import MailboxSplitView from "~/components/MailboxSplitView";
import { TemplateText } from "~/components/ui/TemplateText";
import { MAIL_COMMAND_EVENT } from "~/components/MailKeyboardController";
import { EmptyState } from "~/components/ui/EmptyState";
import { ErrorState } from "~/components/ui/ErrorState";
import { SkeletonRows } from "~/components/ui/SkeletonRows";
import { useSteadyOrder } from "~/hooks/useSteadyOrder";
import { useUIStore } from "~/hooks/useUIStore";
import { holdRowsStill } from "~/lib/still-rows";
import { indexDeliveryHighlights } from "~/lib/delivery-highlights";
import { explainFailedDelivery } from "../../shared/delivery-failure";
import { type MailCommand } from "~/lib/mail-keyboard";
import { visibleOutboxEmails, shouldLoadOutboundState } from "~/lib/outbound-folder-state";
import { triageTarget, useEmailList, useRowOverrides, useOutboundDeliveries, useSetConversationRead, useTriage, useUpdateEmail, useThreadReplies } from "~/queries/emails";
import { useMailboxes } from "~/queries/mailboxes";
import { useCurrentActor } from "~/queries/shell";
import { listScroll } from "~/components/global/list-conversation";
import { useListSelection } from "~/components/global/cross-list";
import { similarKey, type SimilarScope } from "~/lib/similar-mail";
import { ruleSelection } from "~/lib/rule-selection";
import { laterDone, takePickedLater } from "~/lib/later-time";
import api from "~/services/api";
import type { Email } from "~/types";

// Delivery actions show only on mail still sending, after its delivery state loads.
const SelectSimilarSheet = lazy(() => import("~/components/SelectSimilarSheet"));
const LaterDialog = lazy(() => import("~/components/LaterDialog"));
const OutboundDeliveryActions = lazy(() => import("~/components/OutboundDeliveryActions"));

const IN_FLIGHT = new Set(["queued", "sending", "retrying"]);

export function loader({ params }: LoaderFunctionArgs) {
	const { mailboxId, folder, conversationId } = params;
	if (folder === "today") return redirect("/inbox");
	// A mailbox's Inbox is the one Inbox narrowed to it; mail still sending shows at the top of Sent.
	if (folder === Folders.INBOX) return redirect(mailboxPath(mailboxId!, Folders.INBOX, conversationId));
	if (folder === Folders.OUTBOX && !conversationId) return redirect(mailboxPath(mailboxId!, Folders.SENT));
	if (folder === "snoozed" && !conversationId) return redirect("/later");
	if (folder === Folders.JUNK && !conversationId) return redirect("/junk");
	if (folder === "people" || folder === "attachments" || folder === "search") {
		return redirect(folder === "attachments" ? "/search?tab=files" : "/search");
	}
	if (folder === "settings" || folder === "automations") {
		return redirect(`/settings/${folder === "settings" ? "you" : "rules"}?${new URLSearchParams({ mailbox: mailboxId! })}`);
	}
	return null;
}

const QUIET_LINES: Record<string, { icon: React.ReactNode; title: string; description: string }> = {
	[Folders.SENT]: { icon: <PaperPlaneTiltIcon size={20} />, title: "Sent", description: "Mail you send shows up here." },
	[Folders.DRAFT]: { icon: <FileIcon size={20} />, title: "Drafts", description: "Mail you start and keep for later waits here." },
	[Folders.ARCHIVE]: { icon: <CheckIcon size={20} />, title: "Done", description: "Conversations you mark Done are kept here. Move one to the Inbox to pick it up again." },
	[Folders.TRASH]: { icon: <TrashIcon size={20} />, title: "Trash", description: "Conversations you delete wait here, ready to restore." },
	[Folders.JUNK]: { icon: <ShieldWarningIcon size={20} />, title: "Junk", description: "Spam, phishing and blocked senders land here, away from your Inbox." },
};

const BULK_BY_FOLDER = (folder: string): Set<BulkAction> => {
	if (folder === Folders.OUTBOX || folder === Folders.DRAFT) return new Set();
	const actions = new Set<BulkAction>(["read", "unread", "later", "archive", "trash"]);
	if ([Folders.SENT, Folders.TRASH, Folders.ARCHIVE, Folders.SNOOZED].includes(folder as never)) actions.delete("archive");
	if (folder === Folders.SENT) {
		actions.delete("read");
		actions.delete("unread");
	}
	if (folder === Folders.TRASH || folder === Folders.SNOOZED) {
		actions.delete("trash");
		actions.delete("later");
	}
	return actions;
};

/** A row's place in the list is its message id. */
const emailId = (email: Email) => email.id;

/**
 * A mailbox folder: its conversations newest first, scrolled endlessly. What is open lives in the URL, so Back closes,
 * reload restores and a link opens the same view; what is selected stays beside the list.
 */
export default function EmailListRoute() {
	const { mailboxId = "", folder = Folders.SENT, conversationId } = useParams<{ mailboxId: string; folder: string; conversationId: string }>();
	const [searchParams] = useSearchParams();
	const campaignId = folder === Folders.SENT ? searchParams.get("campaign") : null;
	const navigate = useNavigate();
	const location = useLocation();
	const queryClient = useQueryClient();
	const { requestThreadAction, clearThreadAction } = useUIStore();
	const triage = useTriage();
	const updateEmail = useUpdateEmail();
	const setConversationRead = useSetConversationRead();
	const { data: mailboxes } = useMailboxes();
	const { data: actor } = useCurrentActor();

	const isOutbox = folder === Folders.OUTBOX;
	const isSent = folder === Folders.SENT;
	const rowFolder = folder;

	const [cursorId, setCursorId] = useState<string | null>(null);
	const [laterFor, setLaterFor] = useState<Email[] | null>(null);
	const anchorRef = useRef<string | null>(null);
	// "Select all from this sender" reaches conversations not loaded yet; their rows are held here.
	const selectionCacheKey = ["list-selection-rows", mailboxId, folder];
	const [similar, setSimilar] = useState<Email | null>(null);
	const unloaded = queryClient.getQueryData<Map<string, Email>>(selectionCacheKey) ?? new Map<string, Email>();
	const setUnloaded = (next: Map<string, Email>) => queryClient.setQueryData(selectionCacheKey, next);
	const [selecting, setSelecting] = useState(false);
	const selectRun = useRef(0);
	const toast = useKumoToastManager();

	const list = useEmailList(mailboxId, { folder });
	// Mail still on its way out sits at the top of Sent, its state on the row.
	const sending = useEmailList(mailboxId, { folder: Folders.OUTBOX }, isSent);
	const folderRows = useMemo(() => list.data?.pages.flatMap((page) => page.emails) ?? [], [list.data]);
	const sendingRows = useMemo(() => sending.data?.pages.flatMap((page) => page.emails) ?? [], [sending.data]);
	const rawEmails = useSteadyOrder(folderRows, emailId, `${mailboxId}:${folder}`);
	const totalCount = list.data?.pages[0]?.totalCount ?? 0;
	// Mail on its way out says where it is without a reload: while any is in flight its state is asked for every few seconds.
	const [inFlight, setInFlight] = useState(0);
	const { data: deliveries = [] } = useOutboundDeliveries(mailboxId, [...sendingRows, ...rawEmails], shouldLoadOutboundState(folder), isSent, inFlight ? 3_000 : undefined);
	const deliveryById = useMemo(
		() => new Map([...indexDeliveryHighlights(rawEmails, deliveries), ...deliveries.filter((delivery) => sendingRows.some((row) => row.id === delivery.emailId)).map((delivery) => [delivery.emailId, delivery] as const)]),
		[deliveries, rawEmails, sendingRows],
	);
	// A campaign on its way out is one row; once a copy reaches Sent, Sent's own row for it stands alone.
	const inSent = new Set(rawEmails.flatMap((email) => email.bulk_job_id ? [email.bulk_job_id] : []));
	const sendingNow = isSent || isOutbox ? visibleOutboxEmails(isOutbox ? rawEmails : sendingRows.filter((email) => !email.bulk_job_id || !inSent.has(email.bulk_job_id)), deliveryById) : [];
	const leaving = sendingNow.filter((email) => IN_FLIGHT.has(deliveryById.get(email.id)?.status ?? "queued")).length;
	useEffect(() => {
		// One that left (sent, or failed) moves to its place in Sent at once.
		if (leaving < inFlight) void queryClient.invalidateQueries({ queryKey: ["emails", mailboxId] });
		setInFlight(leaving);
	}, [leaving]);
	const emails = isOutbox ? sendingNow : [...sendingNow, ...rawEmails];
	const ids = useMemo(() => emails.map((email) => email.id), [emails]);
	const selectableIds = emails.filter((row) => !row.bulk_job_id).map((row) => row.id);
	const byId = useMemo(() => new Map(emails.map((email) => [email.id, email])), [emails]);
	const directMessage = isOutbox || folder === Folders.DRAFT;
	const openRow = emails.find((email) => (directMessage ? email.id : email.conversation_id ?? email.thread_id ?? email.id) === conversationId);
	const linkedThread = useThreadReplies(mailboxId, conversationId && !directMessage && !openRow ? conversationId : null);
	const openId = conversationId
		? directMessage ? conversationId : openRow?.id ?? linkedThread.data?.filter((email) => email.folder_id === rowFolder).at(-1)?.id ?? null
		: null;
	useEffect(() => {
		selectRun.current++;
		setSelecting(false);
	}, [mailboxId, folder]);
	const mailbox = mailboxes?.find((box) => box.id === mailboxId);
	const shared = mailbox?.type === "SHARED";
	const canAutoRead = shared || actor?.mailbox === mailboxId;
	const bulk = BULK_BY_FOLDER(folder);
	const folderName = getFolderDisplayName(folder);
	useEffect(() => { if (!conversationId) document.title = folderName; }, [folderName, conversationId, location.key]);
	const listContainer = useRef<HTMLDivElement>(null);
	const listRef = useCallback((node: HTMLDivElement) => {
		listContainer.current = node;
		const release = holdRowsStill(node);
		return () => {
			release();
			listContainer.current = null;
		};
	}, []);
	const scrollKey = mailboxPath(mailboxId, folder);
	// Keep the selection token in the URL while the picked IDs stay on this browser.
	const [selection, setSelection, restoreSelection] = useListSelection(scrollKey);
	// Pages that finish loading after a render set the selection through the latest setter, which knows its URL token.
	const latestSetSelection = useRef(setSelection);
	latestSetSelection.current = setSelection;
	useLayoutEffect(() => {
		if (!conversationId && listContainer.current && list.data) listContainer.current.scrollTop = listScroll.get(scrollKey) ?? 0;
	}, [conversationId, scrollKey, Boolean(list.data)]);
	const openConversation = (email: Email) => {
		setCursorId(email.id);
		const own = email.folder_id === Folders.OUTBOX ? Folders.OUTBOX : folder;
		const id = directMessage || own === Folders.OUTBOX ? email.id : email.conversation_id ?? email.thread_id ?? email.id;
		if (!conversationId && listContainer.current) listScroll.set(scrollKey, listContainer.current.scrollTop);
		const marksRead = canAutoRead && isUnread(email) && rowFolder !== Folders.SENT && !isOutbox;
		// The reader's Undo of a triage puts back the unread messages this open marked read.
		const unreadBeforeOpen = marksRead ? Math.max(1, email.thread_unread_count ?? 1) : undefined;
		navigate({ pathname: mailboxPath(mailboxId, own, id), search: searchParams.toString() }, { replace: Boolean(conversationId), state: { ...(conversationId ? location.state : { listEntry: true }), unreadBeforeOpen }, preventScrollReset: true });
		if (marksRead) {
			const target = triageTarget(email, folder);
			if (target.conversationId) setConversationRead.mutate({ mailboxId, emailId: email.id, conversationId: target.conversationId, folderId: folder, read: true });
			else updateEmail.mutate({ mailboxId, id: email.id, data: { read: true } });
		}
	};
	const closeConversation = () => location.state?.listEntry ? navigate(-1) : navigate({ pathname: mailboxPath(mailboxId, folder), search: searchParams.toString() }, { replace: true, preventScrollReset: true });

	useEffect(() => {
		useUIStore.getState().selectEmail(openId);
	}, [openId]);
	useEffect(() => useUIStore.subscribe((next, previous) => {
		if (openId && next.panelCloses !== previous.panelCloses) closeConversation();
	}), [openId, mailboxId, folder, searchParams, navigate, location.state]);
	useEffect(() => () => clearThreadAction(), [clearThreadAction, folder, mailboxId]);

	// Endless scroll: the next page loads as the end of the list comes near.
	const sentinel = useRef<HTMLDivElement>(null);
	useEffect(() => {
		const node = sentinel.current;
		if (!node || !list.hasNextPage) return;
		const observer = new IntersectionObserver((entries) => {
			if (entries.some((entry) => entry.isIntersecting) && !list.isFetchingNextPage) void list.fetchNextPage();
		}, { root: listContainer.current, rootMargin: "600px" });
		observer.observe(node);
		return () => observer.disconnect();
	}, [list, list.hasNextPage, list.isFetchingNextPage]);

	const check = (email: Email, range: boolean) => {
		const next = new Set(selection);
		if (range && anchorRef.current && byId.has(anchorRef.current)) {
			const [from, to] = [ids.indexOf(anchorRef.current), ids.indexOf(email.id)].sort((a, b) => a - b);
			for (const id of ids.slice(from, to + 1)) if (!byId.get(id)?.bulk_job_id) next.add(id);
		} else if (next.has(email.id)) next.delete(email.id);
		else next.add(email.id);
		anchorRef.current = email.id;
		setSelection(next);
	};
	const selectedEmails = [...selection].map((id) => byId.get(id) ?? unloaded.get(id)).filter((email): email is Email => Boolean(email && !email.bulk_job_id));
	const clearSelection = () => {
		selectRun.current++;
		setSelecting(false);
		setUnloaded(new Map());
		setSelection(new Set());
	};
	// A rule matches every sender in the selection, one or many.
	const ruleSenders = [...new Set(selectedEmails.map((email) => email.sender.toLowerCase()))].join(",");

	const leave = (rows: Email[]) => {
		const gone = new Set(rows.map((row) => row.id));
		if (openId && gone.has(openId)) closeConversation();
		if (selection.size) setSelection(new Set([...selection].filter((id) => !gone.has(id))));

	};

	const runBulk = (action: BulkAction) => {
		const rows = selectedEmails;
		if (rows.length === 0) return;
		const targets = rows.map((row) => triageTarget(row, folder));
		if (action === "archive" || action === "trash") {
			const before = selection;
			void triage({ mailboxId, targets, kind: action, done: `${action === "archive" ? "Done" : "Moved to Trash"}: ${rows.length} conversation${rows.length === 1 ? "" : "s"}`, onUndo: () => restoreSelection(before) });
			leave(rows);
		} else if (action === "later") setLaterFor(rows);
		else {
			const read = action === "read";
			for (const row of rows) {
				const target = triageTarget(row, folder);
				if (target.conversationId) setConversationRead.mutate({ mailboxId, emailId: row.id, conversationId: target.conversationId, folderId: folder, read });
				else updateEmail.mutate({ mailboxId, id: row.id, data: { read } });
			}
		}
	};
	const selectMatching = (matches: (row: Email) => boolean, initial: ReadonlySet<string>) => {
		const next = new Set([...initial, ...emails.filter(matches).map((row) => row.id)]);
		if (!list.hasNextPage) {
			setSelection(next);
			return;
		}
		const run = ++selectRun.current;
		// What is loaded is ticked at once; the rest joins as its pages arrive.
		setSelection(next);
		setSelecting(true);
		const signal = AbortSignal.timeout(6_000);
		const page = (n: number) => api.listEmails(mailboxId, { folder, threaded: "true", limit: "100", page: String(n) }, { signal }) as Promise<{ emails: Email[]; totalCount: number }>;
		void page(1).then(async (first) => {
			const results = [...first.emails];
			const last = Math.ceil(first.totalCount / 100);
			for (let start = 2; start <= last; start += 5) {
				if (run !== selectRun.current) return;
				const batch = await Promise.all(Array.from({ length: Math.min(5, last - start + 1) }, (_, index) => page(start + index)));
				results.push(...batch.flatMap((result) => result.emails));
			}
			if (run !== selectRun.current) return;
			const found = results.filter(matches);
			setUnloaded(new Map([...unloaded, ...found.map((row) => [row.id, row] as const)]));
			latestSetSelection.current(new Set([...next, ...found.map((row) => row.id)]));
		}).catch(() => {
			if (run !== selectRun.current) return;
			latestSetSelection.current(next);
			toast.add({ title: "Some mail could not be selected", description: "Only conversations shown are selected.", variant: "error" });
		}).finally(() => {
			if (run === selectRun.current) setSelecting(false);
		});
	};
	const selectSender = (email: Email, scope: SimilarScope) => {
		const key = similarKey(scope);
		const value = key(email);
		if (value) selectMatching((row) => key(row) === value, selection);
	};

	const rowCalls = useRef({ openConversation, check, leave });
	rowCalls.current = { openConversation, check, leave };

	// The keyboard acts on the row under the cursor (j/k), or the open one.
	useEffect(() => {
		const onCommand = (event: Event) => {
			const command = (event as CustomEvent<MailCommand>).detail;
			if (command === "refresh") {
				void queryClient.invalidateQueries({ queryKey: ["emails", mailboxId] });
				return;
			}
			if (command === "close-surface") {
				if (selection.size || selecting) clearSelection();
				return;
			}
			if (emails.length === 0) return;
			// With rows ticked and nothing open, e and # act on the ticked rows.
			if ((command === "archive" || command === "trash") && selectedEmails.length && !openId) {
				if (bulk.has(command)) runBulk(command);
				return;
			}
			// The focused row is the cursor the person sees; state can trail it by a render when keys come fast.
			const focusedId = document.activeElement?.closest("[data-email-id]")?.getAttribute("data-email-id");
			const currentId = focusedId ?? cursorId ?? openId;
			const index = currentId ? ids.indexOf(currentId) : -1;
			if (command === "next-message" || command === "previous-message") {
				const nextIndex = command === "next-message" ? Math.min(index + 1, ids.length - 1) : Math.max(index < 0 ? ids.length - 1 : index - 1, 0);
				const next = emails[nextIndex];
				setCursorId(next.id);
				if (openId) openConversation(next);
				const row = document.querySelector<HTMLElement>(`[data-email-id="${CSS.escape(next.id)}"]`);
				row?.querySelector<HTMLElement>("[data-row-open]")?.focus({ preventScroll: true });
				row?.scrollIntoView({ block: "nearest" });
				return;
			}
			const target = currentId ? byId.get(currentId) : command === "open-message" ? emails[0] : undefined;
			if (!target || (target.bulk_job_id && command !== "open-message")) return;
			const one = triageTarget(target, folder);
			switch (command) {
				case "open-message":
					openConversation(target);
					return;
				case "reply":
				case "reply-all":
				case "forward":
					// An open conversation answers these itself.
					if (!openId && !isOutbox && folder !== Folders.DRAFT) {
						openConversation(target);
						requestThreadAction({ emailId: target.id, action: command });
					}
					return;
				case "archive":
				case "trash":
					if (!bulk.has(command)) return;
					void triage({ mailboxId, targets: [one], kind: command, done: command === "archive" ? "Done" : "Moved to Trash" });
					setCursorId(ids[index + 1] ?? ids[index - 1] ?? null);
					// Archiving the open conversation opens the next one, the way a sweep through mail goes on.
					if (openId === target.id && (emails[index + 1] ?? emails[index - 1])) {
						if (selection.has(target.id)) setSelection(new Set([...selection].filter((id) => id !== target.id)));
						openConversation(emails[index + 1] ?? emails[index - 1]);
					} else leave([target]);
					return;
				case "toggle-unread":
					if (!bulk.has("read")) return;
					if (one.conversationId) setConversationRead.mutate({ mailboxId, emailId: target.id, conversationId: one.conversationId, folderId: folder, read: isUnread(target) });
					else updateEmail.mutate({ mailboxId, id: target.id, data: { read: isUnread(target) } });
					return;
				case "later": {
					if (!bulk.has("later")) return;
					const at = takePickedLater();
					if (!at) return setLaterFor([target]);
					void triage({ mailboxId, targets: [one], kind: "later", until: at.toISOString(), done: laterDone(at) });
					if (folder !== Folders.SENT) leave([target]);
					return;
				}
				default:
			}
		};
		window.addEventListener(MAIL_COMMAND_EVENT, onCommand);
		return () => window.removeEventListener(MAIL_COMMAND_EVENT, onCommand);
	});

	const empty = (() => {
		const quiet = QUIET_LINES[folder] ?? { icon: <EnvelopeSimpleIcon size={20} />, title: folderName, description: `Conversations you move to ${folderName} show up here.` };
		return (
			<EmptyState
				icon={quiet.icon}
				title={quiet.title}
				description={quiet.description}
			/>
		);
	})();

	if (conversationId && !openId && linkedThread.isError) {
		return <ErrorState title="Conversation Could Not Open" onRetry={() => void linkedThread.refetch()} retrying={linkedThread.isFetching} />;
	}
	if (conversationId && !openId && linkedThread.isSuccess) {
		return <EmptyState icon={<EnvelopeSimpleIcon size={20} />} title="Conversation Moved" action={<Button variant="secondary" onClick={closeConversation}>Back to the list</Button>} />;
	}
	if (conversationId && !openId && !list.data) return <SkeletonRows count={4} label="Opening conversation" />;

	return (
		<MailboxSplitView selectedEmailId={openId} folderId={rowFolder} panel={campaignId && <CampaignPanel mailboxId={mailboxId} jobId={campaignId}
			subject={emails.find((email) => email.bulk_job_id === campaignId)?.subject ?? ""}
			onClose={() => navigate({ pathname: mailboxPath(mailboxId, folder) }, { replace: true, preventScrollReset: true })} />}>
			{/* Every part keeps its place while the mailbox loads: the address has its room, and on a phone or beside an open conversation the tabs their own row. */}
			<header className="@container flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 px-3 pt-3 pb-1 sm:px-4">
				<h1 className="min-w-0 truncate text-lg font-semibold text-kumo-default">{folderName}</h1>
				<bdi dir="ltr" className="min-h-5 min-w-0 flex-1 truncate text-sm text-kumo-subtle">{mailbox?.email ?? (mailboxId.includes("@") ? mailboxId : "")}</bdi>
			</header>
			{(emails.length > 0 || totalCount > 0) && bulk.size > 0 && (folder !== Folders.SENT || selectableIds.length > 0) && (
				<BatchTriageToolbar
					loadedCount={selectableIds.length}
					totalCount={isOutbox ? emails.length : totalCount}
					selectedCount={selectedEmails.length}
					selecting={selecting}
					allowed={bulk}
					onToggleAll={() => (selectedEmails.length >= selectableIds.length ? clearSelection() : selectMatching((row) => !row.bulk_job_id, new Set()))}
					onClear={clearSelection}
					onAction={runBulk}
					onMakeRule={ruleSenders ? () => navigate(`/settings/rules?${new URLSearchParams({ mailbox: mailboxId, from: ruleSenders })}`, { state: { ruleSelection: ruleSelection(selectedEmails) } }) : undefined}
				/>
			)}
			{list.isPending && bulk.size > 0 && <div aria-hidden className="min-h-10 shrink-0 border-b border-kumo-line" />}
			<div ref={listRef} className="min-h-0 flex-1 overflow-y-auto" aria-busy={list.isFetching}>
				{list.isPending ? (
					<SkeletonRows label="Loading conversations" />
				) : list.isError && emails.length === 0 ? (
					<ErrorState title="Conversations Could Not Load" retrying={list.isFetching} onRetry={() => void list.refetch()} />
				) : emails.length === 0 && totalCount > 0 ? (
					// Every loaded row just left (a whole page archived): the rest are on their way, not gone.
					<SkeletonRows label="Loading conversations" />
				) : emails.length === 0 ? (
					empty
				) : (
					<div role="list" aria-label={`${folderName} conversations`}>
						{emails.map((email) => {
							if (email.bulk_job_id) return <div key={`campaign:${email.bulk_job_id}`} data-email-id={email.id} role="listitem">
								<Link data-row-open to={{ pathname: mailboxPath(mailboxId, folder), search: `?${new URLSearchParams({ campaign: email.bulk_job_id })}` }}
									className={`flex items-center gap-3 border-b border-kumo-line px-4 py-2.5 hover:bg-kumo-tint focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-kumo-ring ${campaignId === email.bulk_job_id ? "bg-kumo-tint" : ""}`}>
									<PaperPlaneTiltIcon size={16} className="shrink-0 text-kumo-subtle" aria-hidden="true" />
									<span className="min-w-0 flex-1">
										<span dir="auto" className="block truncate text-sm font-medium">{email.subject ? <TemplateText text={email.subject} /> : "Message to many people"}</span>
										<span className="text-xs text-kumo-subtle tabular-nums"><CampaignRowStatus mailboxId={mailboxId} email={email} /></span>
									</span>
								</Link>
							</div>;
							const delivery = deliveryById.get(email.id);
							const stillSending = email.folder_id === Folders.OUTBOX;
							const undelivered = !stillSending && delivery && ["bounced", "failed", "unknown"].includes(delivery.status) ? delivery : null;
							return (
								<EmailRow
									key={email.id}
									email={email}
									mailboxId={mailboxId}
									folderId={stillSending ? Folders.OUTBOX : rowFolder}
									shared={shared}
									current={openId === email.id}
									keyboardTarget={cursorId === email.id && openId !== email.id}
									checked={bulk.size > 0 ? selection.has(email.id) : undefined}
									onCheck={bulk.size > 0 ? (range) => rowCalls.current.check(email, range) : undefined}
									onOpen={() => rowCalls.current.openConversation(email)}
									onLeave={() => rowCalls.current.leave([email])}
									menuExtra={bulk.size > 0 ? [{
										key: "similar", label: "Select similar…",
										icon: <UsersIcon size={16} />, run: () => setSimilar(email),
									}] : undefined}
									trailing={stillSending && delivery ? <Suspense><OutboundDeliveryActions mailboxId={mailboxId} delivery={delivery} compact /></Suspense> : undefined}
									note={undelivered ? (
										<span className="flex min-w-0 items-center gap-1.5 text-xs">
											<span className="shrink-0 rounded-sm bg-kumo-danger/10 px-1.5 py-px text-2xs font-semibold text-kumo-danger">Couldn’t deliver</span>
											<span dir="auto" className="truncate text-kumo-danger">{explainFailedDelivery(undelivered).reason}</span>
										</span>
									) : undefined}
								/>
							);
						})}
						<div ref={sentinel} aria-hidden="true" />
						{list.isFetchingNextPage && <SkeletonRows label="Loading more conversations" count={3} />}
					</div>
				)}
			</div>
			{similar && <Suspense><SelectSimilarSheet email={similar} onPick={(scope) => selectSender(similar, scope)} onClose={() => setSimilar(null)} /></Suspense>}
			{laterFor && (
				<Suspense><LaterDialog
					mailboxId={mailboxId}
					target={laterFor.map((row) => triageTarget(row, folder))}
					open
					onOpenChange={(open) => !open && setLaterFor(null)}
					onDone={folder === Folders.SENT ? undefined : () => leave(laterFor)}
				/></Suspense>
			)}
		</MailboxSplitView>
	);
}
