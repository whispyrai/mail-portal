// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import { Button, useKumoToastManager } from "@cloudflare/kumo";
import {
	ArrowBendDoubleUpLeftIcon,
	ArrowBendUpLeftIcon,
	ArrowBendUpRightIcon,
	ArrowCounterClockwiseIcon,
	ArrowsVerticalIcon,
	CheckIcon,
	ClockIcon,
	EnvelopeOpenIcon,
	EnvelopeSimpleIcon,
	FolderSimpleIcon,
	KeyboardIcon,
	TrashIcon,
	TrayIcon,
	WarningOctagonIcon,
} from "@phosphor-icons/react";
import { skipToken, useQueries } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { MAIL_COMMAND_EVENT } from "~/components/MailKeyboardController";
import type { MailCommand } from "~/lib/mail-keyboard";
import { useLocation, useParams } from "react-router";
import { usePreparedReply } from "~/queries/ai";
import { Folders } from "shared/folders";
import { normalizedAddress, sendableRecipients } from "shared/recipient-addresses";
import ConversationBrief from "~/components/email-panel/ConversationBrief";
import { newestReplyAllMessage, replyAllRecipientCount } from "~/lib/reply-all-message";
import { firstName, teammateLines } from "~/components/email-panel/conversation-facts";
import EmailPanelDialogs from "~/components/email-panel/EmailPanelDialogs";
import EmailPanelHeader from "~/components/email-panel/EmailPanelHeader";
import EmailPanelToolbar, { BackButton, type ToolbarAction } from "~/components/email-panel/EmailPanelToolbar";
import { useMessageTrust, useReportPhishing } from "~/components/email-panel/MessageTrust";
import type { PanelMenuItem } from "~/components/email-panel/PanelMenu";
import ThreadMessage, { type MessageAction } from "~/components/email-panel/ThreadMessage";
import LaterDialog from "~/components/LaterDialog";
import OutboundDeliveryActions from "~/components/OutboundDeliveryActions";
import { useConfirm } from "~/components/ui/Confirm";
import { EmptyState } from "~/components/ui/EmptyState";
import { ErrorState } from "~/components/ui/ErrorState";
import { useNotice } from "~/components/ui/notice";
import { useIsPhone } from "~/components/ui/Sheet";
import { useUIStore, type ThreadAction } from "~/hooks/useUIStore";
import { evaluateStoredDraftAttachments } from "~/lib/compose-attachment-policy";
import { LogicalSendIdentity } from "~/lib/compose-send-identity";
import { composeSurface, INLINE_COMPOSE_HOST_ID } from "~/lib/compose-surface";
import { deliveryFailureQuery } from "~/components/email-panel/DeliveryFailureNotice";
import { planComposeEnqueueResult } from "~/lib/outbound-enqueue-outcome";
import { recipientProblem } from "~/lib/recipient-input";
import { toEmailListValue, toIsoDate } from "~/lib/utils";
import { buildEmailBodyQueryOptions } from "~/queries/email-body";
import {
	triageTarget,
	useDiscardDraft,
	useEmail,
	useOutboundDeliveries,
	useRestoreEmail,
	useSetConversationRead,
	useThreadReplies,
	useTriage,
	useUpdateEmail,
} from "~/queries/emails";
import { useReplyToEmail, useSaveDraft, useSendEmail } from "~/queries/compose";
import { useMailbox, useMailboxes } from "~/queries/mailboxes";
import { useConversationActivity, useConversationPresence, useReportPresence } from "~/queries/presence";
import { useConversationBrief } from "~/queries/ai";
import api from "~/services/api";
import { ApiError } from "~/services/api-request";
import type { Email, Mailbox } from "~/types";
import { ToastSlot } from "~/components/ui/ToastSlot";

function EmailPanelSkeleton() {
	return (
		<div className="animate-pulse space-y-4 p-5 motion-reduce:animate-none">
			<div className="h-5 w-2/3 rounded bg-kumo-fill" />
			<div className="flex items-center gap-3"><div className="size-8 rounded-full bg-kumo-fill" /><div className="flex-1 space-y-2"><div className="h-3 w-40 rounded bg-kumo-fill" /><div className="h-2.5 w-24 rounded bg-kumo-fill" /></div></div>
			<div className="space-y-2 pt-4"><div className="h-2.5 w-full rounded bg-kumo-fill" /><div className="h-2.5 w-5/6 rounded bg-kumo-fill" /><div className="h-2.5 w-4/6 rounded bg-kumo-fill" /></div>
		</div>
	);
}

function ThreadSkeleton() {
	return (
		<div aria-hidden="true" className="animate-pulse space-y-3 px-4 pt-4 motion-reduce:animate-none md:px-6">
			<div className="flex items-center gap-3"><div className="size-8 rounded-full bg-kumo-fill" /><div className="flex-1 space-y-2"><div className="h-3 w-40 rounded bg-kumo-fill" /><div className="h-2.5 w-24 rounded bg-kumo-fill" /></div></div>
			<div className="space-y-2 pt-2"><div className="h-2.5 w-full rounded bg-kumo-fill" /><div className="h-2.5 w-5/6 rounded bg-kumo-fill" /><div className="h-2.5 w-4/6 rounded bg-kumo-fill" /></div>
		</div>
	);
}

/** Conversations that have settled once: opened again from the cache, they show at once, with no skeleton. */
const settledConversations = new Set<string>();
/** How long an opening conversation waits for its Brief before the Brief holds its own space instead. */
const BRIEF_WAIT_MS = 700;
const BODY_WAIT_MS = 600;

/** Folders a conversation can be triaged out of; Drafts and the Outbox have their own toolbars. */
const NO_ARCHIVE = new Set<string>([Folders.ARCHIVE, Folders.SENT, Folders.TRASH]);
/** Done and Junk hand a conversation back to the Inbox; everything else can be marked Done. */
const TO_INBOX = new Set<string>([Folders.ARCHIVE, Folders.JUNK]);
const NO_LATER = new Set<string>([Folders.TRASH, Folders.JUNK]);

export default function EmailPanel({ emailId, folderId: listFolder }: { emailId: string; folderId?: string }) {
	const { mailboxId, folder: routeFolder } = useParams<{ mailboxId: string; folder: string }>();
	const folder = listFolder ?? routeFolder;
	const location = useLocation();
	const unreadBeforeOpen: number | undefined = location.state?.unreadBeforeOpen;
	const emailQuery = useEmail(mailboxId, emailId);
	const email = emailQuery.data;
	// A message with no thread is read as a thread of one, so it carries who wrote it like every other.
	const { data: threadRepliesRaw, isFetched: threadRepliesFetched } = useThreadReplies(mailboxId, email && (email.thread_id ?? email.id));
	const updateEmail = useUpdateEmail();
	const setConversationRead = useSetConversationRead();
	const triage = useTriage();
	const discardDraftMut = useDiscardDraft();
	const restoreEmailMut = useRestoreEmail();
	const sendEmailMut = useSendEmail();
	const replyMut = useReplyToEmail();
	const saveDraftMut = useSaveDraft();
	const { data: currentMailbox } = useMailbox(mailboxId) as { data?: Mailbox };
	const { data: mailboxes = [] } = useMailboxes();
	const { closePanel, startCompose, isComposing, composeOptions, selectedEmailId, trackSend, pendingThreadAction, clearThreadAction } = useUIStore();
	const isInlineComposing = isComposing && composeSurface(composeOptions, selectedEmailId) === "inline";
	const toastManager = useKumoToastManager();
	const ask = useConfirm();
	const notice = useNotice();
	const phone = useIsPhone();
	const [isSending, setIsSending] = useState(false);
	const draftSendIdentityRef = useRef(new LogicalSendIdentity());
	const [sourceViewEmail, setSourceViewEmail] = useState<Email | null>(null);
	const [expandedMessages, setExpandedMessages] = useState<Set<string>>(new Set());
	const conversationScrollRef = useRef<HTMLDivElement>(null);
	const pendingMessageFocusRef = useRef<string | null>(null);
	// A message brought back after a send or a closed reply is only scrolled to when it is out of sight.
	const revealOnlyRef = useRef(false);
	const [isLaterOpen, setIsLaterOpen] = useState(false);
	const isDraftFolder = folder === Folders.DRAFT;
	const isOutboxFolder = folder === Folders.OUTBOX || email?.folder_id === Folders.OUTBOX;
	const { data: outboundDeliveries = [] } = useOutboundDeliveries(mailboxId, email ? [email] : [], isOutboxFolder);
	const outboundDelivery = outboundDeliveries.find((delivery) => delivery.emailId === emailId);

	// A thread reads like a chat: oldest at the top, newest at the bottom.
	const allMessages = useMemo(() => {
		if (!email) return [];
		const replies = (threadRepliesRaw ?? []).filter((message) => message.id !== email.id);
		const author = threadRepliesRaw?.find((message) => message.id === email.id);
		return [{ ...email, sent_by_name: author?.sent_by_name, sent_by_you: author?.sent_by_you }, ...replies].sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());
	}, [threadRepliesRaw, email]);
	const draftMessageIds = useMemo(
		() => new Set(allMessages.filter((message) => message.folder_id === Folders.DRAFT || (isDraftFolder && message.id === emailId)).map((message) => message.id)),
		[allMessages, isDraftFolder, emailId],
	);
	// Route-level mailboxId is often the address itself, so it stands in while the mailbox record loads.
	const selfAddress = normalizedAddress(currentMailbox?.email ?? mailboxId ?? "");
	const isSelf = (message: Email) => selfAddress !== "" && normalizedAddress(message.sender) === selfAddress;

	// Messages that can be answered: part of the conversation, not a draft, not still in the Outbox.
	const answerable = useMemo(
		() => allMessages.filter((message) => !draftMessageIds.has(message.id) && message.folder_id !== Folders.OUTBOX),
		[allMessages, draftMessageIds],
	);
	// What Reply, Reply all, Forward and their keys answer: the message being read (last clicked, focused or typed
	// in), else the newest one.
	const [readingId, setReadingId] = useState<string | null>(null);
	const latestMessage = answerable.find((message) => message.id === readingId) ?? answerable.at(-1) ?? email;
	const replyAllTo = newestReplyAllMessage(answerable, currentMailbox?.email ?? mailboxId ?? "") ?? latestMessage;
	const threadHasOthers = replyAllTo && replyAllRecipientCount(replyAllTo, currentMailbox?.email ?? mailboxId ?? "") > 1;
	const replyAllTrust = useMessageTrust(mailboxId ?? "", replyAllTo?.id ?? "", !!replyAllTo && !isSelf(replyAllTo));
	// Phishing is never answered: the bar and its keys stay off for it.
	const latestTrust = useMessageTrust(mailboxId ?? "", latestMessage?.id ?? "", !!latestMessage && !isSelf(latestMessage));
	const reportLatest = useReportPhishing(mailboxId ?? "", latestMessage?.id ?? "", closePanel);
	// The Brief reads the whole conversation: it follows the newest message, never the one being read.
	const newestAnswerableId = answerable.at(-1)?.id ?? email?.id ?? "";
	usePreparedReply(mailboxId ?? "", email?.conversation_id ?? email?.thread_id ?? email?.id, newestAnswerableId);

	// Forward quotes the message being read, so its body is fetched even while collapsed.
	const latestBodyId = latestMessage?.body_external ? latestMessage.id : undefined;
	const activeExternalBodyIds = useMemo(() => {
		if (!email) return [];
		const ids = new Set<string>();
		if (email.body_external) ids.add(email.id);
		if (latestBodyId) ids.add(latestBodyId);
		for (const message of allMessages) if (message.body_external && expandedMessages.has(message.id)) ids.add(message.id);
		return [...ids];
	}, [allMessages, email, expandedMessages, latestBodyId]);
	const externalBodyQueries = useQueries({
		queries: mailboxId ? activeExternalBodyIds.map((messageId) => buildEmailBodyQueryOptions(mailboxId, messageId)) : [],
	});
	const externalBodyQueriesById = useMemo(
		() => new Map(activeExternalBodyIds.map((messageId, index) => [messageId, externalBodyQueries[index]])),
		[activeExternalBodyIds, externalBodyQueries],
	);
	/** The message with its complete body, or null while that body is loading. */
	const withCompleteBody = (message: Email): Email | null => {
		if (!message.body_external) return message;
		const body = externalBodyQueriesById.get(message.id)?.data;
		return body === undefined ? null : { ...message, body };
	};

	const answersThisConversation = isComposing && Boolean(composeOptions.originalEmail) && allMessages.some((message) => message.id === composeOptions.originalEmail?.id);
	// A draft names what it answers by id, or by Message-ID once it came back from a canceled send.
	const answeredBy = (draft: Email) => allMessages.find((message) => message.id === draft.in_reply_to || message.message_id === draft.in_reply_to);
	// A reply already started here is picked up again, never a second one beside it.
	const replyTo = (message: Email, mode: "reply" | "reply-all", aiDraft?: ThreadAction["aiDraft"]) => {
		if (answersThisConversation) return;
		const draft = [...allMessages].reverse().find((candidate) => draftMessageIds.has(candidate.id) && candidate.in_reply_to);
		if (!draft) startCompose({ mode, originalEmail: message, aiDraft });
		else startCompose({ mode, originalEmail: answeredBy(draft) ?? message, draftEmail: draft, aiDraft });
	};

	// A keyboard Reply, Reply all or Forward from the list runs here against the same newest message, once it has loaded.
	useEffect(() => {
		if (!pendingThreadAction || pendingThreadAction.emailId !== emailId) return;
		if (!email || !latestMessage || (email.thread_id && !threadRepliesFetched) || !latestTrust.checked) return;
		if (pendingThreadAction.action === "reply-all" && !replyAllTrust.checked) return;
		if ((pendingThreadAction.action === "reply-all" ? replyAllTrust : latestTrust).unsafe) {
			clearThreadAction();
			return;
		}
		const { action, aiDraft } = pendingThreadAction;
		if (action !== "forward") {
			clearThreadAction();
			replyTo(action === "reply-all" ? replyAllTo ?? latestMessage : latestMessage, action, aiDraft);
			return;
		}
		const complete = withCompleteBody(latestMessage);
		if (complete) {
			clearThreadAction();
			startCompose({ mode: "forward", originalEmail: complete });
		} else if (externalBodyQueriesById.get(latestMessage.id)?.isError) {
			clearThreadAction();
			toastManager.add({ title: "This message could not be loaded to forward", variant: "error" });
		}
	});

	// R, A and F answer the open conversation from any list: the bar's own buttons, by key.
	const keyAnswerRef = useRef<((command: MailCommand) => void) | null>(null);
	useEffect(() => {
		const onCommand = (event: Event) => keyAnswerRef.current?.((event as CustomEvent<MailCommand>).detail);
		window.addEventListener(MAIL_COMMAND_EVENT, onCommand);
		return () => window.removeEventListener(MAIL_COMMAND_EVENT, onCommand);
	}, []);

	const currentEmailId = email?.id;
	const newestMessageId = allMessages.at(-1)?.id;
	// A conversation opens at its subject and Brief; only a citation or a closed reply scrolls to a message.
	const openingRef = useRef(false);
	const [unfolded, setUnfolded] = useState(false);
	// The opened message and the newest one start open, once per selection, so a later reply never re-collapses what the reader opened.
	// Set while rendering, so the first paint of a newly opened message is already its final shape.
	const [seeded, setSeeded] = useState<{ id?: string; newest?: string }>({});
	if (currentEmailId && seeded.id !== currentEmailId) {
		setSeeded({ id: currentEmailId, newest: newestMessageId });
		setReadingId(null);
		setUnfolded(false);
		setExpandedMessages(new Set(newestMessageId ? [currentEmailId, newestMessageId] : [currentEmailId]));
	} else if (currentEmailId && newestMessageId && !seeded.newest) {
		setSeeded({ id: currentEmailId, newest: newestMessageId });
		setExpandedMessages((current) => new Set(current).add(newestMessageId));
	}
	useEffect(() => {
		if (!currentEmailId) return;
		pendingMessageFocusRef.current = currentEmailId;
		revealOnlyRef.current = false;
		openingRef.current = true;
	}, [currentEmailId]);
	// Closing the inline composer hands focus back to the newest message, so the keyboard never lands on nothing.
	const wasInlineComposingRef = useRef(false);
	useEffect(() => {
		if (wasInlineComposingRef.current && !isInlineComposing && newestMessageId) {
			pendingMessageFocusRef.current = newestMessageId;
			revealOnlyRef.current = true;
		}
		wasInlineComposingRef.current = isInlineComposing;
	}, [isInlineComposing, newestMessageId]);
	useEffect(() => {
		const pendingId = pendingMessageFocusRef.current;
		const container = conversationScrollRef.current;
		if (!pendingId || !container) return;
		if (email?.thread_id && !threadRepliesFetched) return;
		const messages = Array.from(container.querySelectorAll<HTMLElement>("[data-conversation-message-id]"));
		const target = messages.find((element) => element.dataset.conversationMessageId === pendingId);
		if (!target) return;
		const pane = container.getBoundingClientRect();
		const top = target.getBoundingClientRect().top;
		// Only this pane scrolls: scrollIntoView would also scroll the clipped frames around it and strand the reader mid-screen.
		if (openingRef.current) container.scrollTop = 0;
		else if (!revealOnlyRef.current || top < pane.top || top > pane.bottom - 48) container.scrollTop += top - pane.top;
		target.focus({ preventScroll: true });
		openingRef.current = false;
		pendingMessageFocusRef.current = null;
	}, [currentEmailId, allMessages.length, expandedMessages, email?.thread_id, threadRepliesFetched, isInlineComposing]);

	// Once the reader scrolls the conversation themselves, nothing that lands later (a sent reply) moves it under them.
	useEffect(() => {
		const container = conversationScrollRef.current;
		if (!container) return;
		const yours = () => { pendingMessageFocusRef.current = null; };
		const keys = (event: KeyboardEvent) => { if (["PageUp", "PageDown", "ArrowUp", "ArrowDown", "Home", "End", " "].includes(event.key) && event.target === container) yours(); };
		container.addEventListener("wheel", yours, { passive: true });
		container.addEventListener("touchmove", yours, { passive: true });
		container.addEventListener("keydown", keys);
		return () => {
			container.removeEventListener("wheel", yours);
			container.removeEventListener("touchmove", yours);
			container.removeEventListener("keydown", keys);
		};
	}, [currentEmailId]);

	// Mail of ours that did not arrive answered nobody: the header never says "You sent" over a failure.
	const ownSent = allMessages.filter((message) => isSelf(message) && !draftMessageIds.has(message.id) && message.folder_id !== Folders.OUTBOX);
	const failures = useQueries({ queries: ownSent.map((message) => ({ ...deliveryFailureQuery(mailboxId ?? "", message.id), enabled: Boolean(mailboxId) })) });
	const undelivered = new Set(ownSent.filter((_, index) => failures[index]?.data).map((message) => message.id));

	// A reply just sent stays in view, open, and says "Sent" once it has left: it never just vanishes with its countdown.
	const pendingSends = useUIStore((state) => state.pendingSends);
	const sendsHere = pendingSends.filter((send) => allMessages.some((message) => message.id === send.emailId));
	const sendDeliveries = useQueries({ queries: sendsHere.map((send) => ({ queryKey: ["outbound", send.mailboxId, "send", send.deliveryId], queryFn: skipToken })) });
	const leftAt = new Set(sendsHere.filter((_, index) => (sendDeliveries[index]?.data as { status?: string } | null | undefined)?.status === "sent").map((send) => send.emailId));
	const shownSendsRef = useRef(new Set<string>());
	useEffect(() => {
		const fresh = sendsHere.map((send) => send.emailId).filter((id) => !shownSendsRef.current.has(id));
		if (!fresh.length) return;
		for (const id of fresh) shownSendsRef.current.add(id);
		pendingMessageFocusRef.current = fresh.at(-1)!;
		revealOnlyRef.current = true;
		setExpandedMessages((current) => new Set([...current, ...fresh]));
	}, [sendsHere.map((send) => send.emailId).join()]);

	const conversationId = email ? (email.conversation_id ?? email.thread_id ?? email.id) : undefined;
	useEffect(() => { if (email) document.title = email.subject || "(no subject)"; }, [email?.subject, emailId]);
	// The Brief lands with the conversation: the thread waits a moment for it once, on opening. A Brief still being
	// written after that holds its own space, so nothing under the reader ever moves.
	const showsBrief = !isDraftFolder && !isOutboxFolder && Boolean(conversationId);
	const brief = useConversationBrief(showsBrief && threadRepliesFetched ? mailboxId : undefined, conversationId, newestAnswerableId);
	const briefPending = showsBrief && !brief.data && !brief.isError;
	const [briefWaitOver, setBriefWaitOver] = useState<string | null>(null);
	useEffect(() => {
		if (!conversationId || !threadRepliesFetched || briefWaitOver === conversationId) return;
		if (!briefPending) return setBriefWaitOver(conversationId);
		const timer = window.setTimeout(() => setBriefWaitOver(conversationId), BRIEF_WAIT_MS);
		return () => window.clearTimeout(timer);
	}, [conversationId, threadRepliesFetched, briefPending, briefWaitOver]);
	// Then each open message's body sizes itself out of sight, so a body growing to its height never pushes the rows under it.
	const messagesRef = useRef<HTMLDivElement>(null);
	const [bodiesSized, setBodiesSized] = useState<string | null>(null);
	useEffect(() => {
		const box = messagesRef.current;
		if (!conversationId || !box || briefWaitOver !== conversationId || bodiesSized === conversationId) return;
		const sized = () => {
			const frames = [...box.querySelectorAll("iframe")];
			return frames.length > 0 && frames.every((frame) => frame.offsetHeight > 0 || frame.classList.contains("hidden"));
		};
		let frame = 0;
		const done = () => { settledConversations.add(conversationId); setBodiesSized(conversationId); };
		const check = () => { if (sized()) done(); else frame = requestAnimationFrame(check); };
		check();
		const timer = window.setTimeout(done, BODY_WAIT_MS);
		return () => { cancelAnimationFrame(frame); window.clearTimeout(timer); };
	}, [conversationId, briefWaitOver, bodiesSized]);
	const holdsThread = !(conversationId && settledConversations.has(conversationId)) && (briefWaitOver !== conversationId || bodiesSized !== conversationId);
	useReportPresence(mailboxId, conversationId, answersThisConversation ? "replying" : "viewing");
	const presence = useConversationPresence(mailboxId, conversationId);
	const activity = useConversationActivity(mailboxId, conversationId);
	const isShared = mailboxes.find((mailbox) => mailbox.id.toLowerCase() === mailboxId?.toLowerCase() || mailbox.email.toLowerCase() === mailboxId?.toLowerCase())?.type === "SHARED";
	const nameOf = (address: string) => {
		const own = mailboxes.find((mailbox) => mailbox.type !== "SHARED" && normalizedAddress(mailbox.email) === normalizedAddress(address));
		return firstName(own?.name || address);
	};

	// A draft that is gone was sent or discarded on purpose: the list is where the writer goes next.
	const gone = emailQuery.error instanceof ApiError && emailQuery.error.status === 404;
	useEffect(() => {
		if (gone && isDraftFolder) closePanel();
	}, [gone, isDraftFolder, closePanel]);

	if (emailQuery.isError) {
		if (gone) {
			return (
				<PanelFrame onClose={closePanel}>
					<EmptyState
						icon={<FolderSimpleIcon size={20} />}
						title="This Conversation Was Deleted"
						description="It may be in Trash, or someone on your team moved it."
						action={<Button variant="secondary" onClick={closePanel}>Back to the list</Button>}
					/>
				</PanelFrame>
			);
		}
		return (
			<PanelFrame onClose={closePanel}>
				<ErrorState title="Couldn't Open This Conversation" onRetry={() => void emailQuery.refetch()} retrying={emailQuery.isFetching} />
			</PanelFrame>
		);
	}
	if (!email || !mailboxId) {
		keyAnswerRef.current = null;
		return <EmailPanelSkeleton />;
	}

	const latest = latestMessage ?? email;
	const folderId = folder ?? email.folder_id ?? Folders.INBOX;
	const isTrash = folderId === Folders.TRASH;
	const conversationLoaded = threadRepliesFetched;
	const canForwardLatest = conversationLoaded && withCompleteBody(latest) !== null;
	const showsReplyActions = !isDraftFolder && !isOutboxFolder && conversationLoaded && !isInlineComposing;
	const latestOutbound = [...ownSent].reverse().find((message) => !undelivered.has(message.id));
	const lastReplyAt = latestOutbound && toIsoDate(latestOutbound.date);
	const lastReplier = latestOutbound?.sent_by_you ? "You" : latestOutbound?.sent_by_name && firstName(latestOutbound.sent_by_name);
	// Mail we started, with nothing back yet, was sent, not replied to.
	const answered = latestOutbound && allMessages.slice(0, allMessages.indexOf(latestOutbound)).some((message) => !isSelf(message));
	const lastReply = isShared && lastReplier && lastReplyAt ? { name: lastReplier, at: new Date(lastReplyAt), verb: answered ? "replied" : "sent" } : null;

	const answer = (message: Email, action: MessageAction) => {
		setReadingId(message.id);
		if (action !== "forward") {
			replyTo(message, action);
			return;
		}
		const complete = withCompleteBody(message);
		if (complete) startCompose({ mode: "forward", originalEmail: complete });
		else toastManager.add({ title: "This message is still loading. Forward it again in a moment." });
	};
	// While the composer is open on this conversation, its own autosaved draft is the composer: no second "Draft reply" row.
	const shownMessages = isInlineComposing && answersThisConversation
		? allMessages.filter((message) => !draftMessageIds.has(message.id))
		: allMessages;
	// Unread mail is the newest in the folder, so the messages opening marked read are the last ones that came in.
	const openedUnread = unreadBeforeOpen
		? allMessages.filter((message) => (message.folder_id ?? folderId) === folderId && !isSelf(message) && !draftMessageIds.has(message.id)).slice(-unreadBeforeOpen).map((message) => message.id)
		: undefined;
	const target = { ...triageTarget({ ...email, thread_count: allMessages.length }, folderId), unreadBeforeOpen: openedUnread };
	const leave = (kind: "archive" | "trash" | "inbox", done: string) => {
		void triage({ mailboxId, targets: [target], kind, done });
		// The row leaves the list in the first paint; the pane closes after it.
		requestAnimationFrame(() => setTimeout(closePanel));
	};
	const toggleRead = () => {
		const read = !email.read;
		if (target.conversationId) setConversationRead.mutate({ mailboxId, emailId: email.id, conversationId: target.conversationId, folderId, read });
		else updateEmail.mutate({ mailboxId, id: email.id, data: { read } });
		if (!read) closePanel();
	};
	const restore = () =>
		restoreEmailMut.mutate(
			{ mailboxId, id: email.id },
			{
				onSuccess: () => {
					notice.done("Conversation restored");
					closePanel();
				},
				onError: (error) => notice.failed("Couldn't restore the conversation", error, restore),
			},
		);
	const fixDelivery = (message: Email) => (badAddress: string) => {
		const complete = withCompleteBody(message) ?? message;
		startCompose({ mode: "new", draftEmail: { ...complete, id: "", in_reply_to: null }, highlightRecipient: badAddress, correctsEmailId: message.id, draftMailboxId: mailboxId });
	};

	const handleEditDraft = (draft: Email = email) => {
		if (draft.in_reply_to) startCompose({ mode: "reply", originalEmail: answeredBy(draft), draftEmail: draft });
		else startCompose({ mode: "new", originalEmail: undefined, draftEmail: draft });
	};
	const handleDeleteDraft = (draft: Email = email) =>
		ask({
			title: "Discard Draft?",
			description: "This draft goes away for good.",
			confirmLabel: "Discard",
			destructive: true,
			action: () =>
				discardDraftMut.mutateAsync({ mailboxId, id: draft.id, version: draft.draft_version ?? 1 }).then(() => {
					notice.done("Draft discarded");
					if (draft.id === emailId) closePanel();
				}),
		});

	const handleSendDraft = async (draftMsg: Email = email) => {
		let target = draftMsg;
		if (!currentMailbox) return;
		setIsSending(true);
		try {
			const fresh = (await api.getEmail(mailboxId, target.id)) as Email;
			if (fresh) target = fresh;
			const fromName = currentMailbox.settings?.fromName || currentMailbox.name;
			const from = fromName && fromName !== currentMailbox.email ? { email: currentMailbox.email, name: fromName } : currentMailbox.email;
			const enqueueDraft = async (draft: Email) => {
				if (!draft.recipient) throw new Error("Add a recipient to send this draft.");
				if (!draft.draft_version) throw new Error("Reload this draft before sending it.");
				const draftRecipients = { to: draft.recipient, cc: draft.cc ?? "", bcc: draft.bcc ?? "" };
				const recipientError = recipientProblem(draftRecipients);
				if (recipientError) throw new Error(recipientError);
				const recipients = sendableRecipients(draftRecipients);
				const attachmentPolicy = evaluateStoredDraftAttachments(draft.id, draft.attachments, draft.body ?? "");
				if (!attachmentPolicy.ok) throw new Error(attachmentPolicy.error);
				const sendPayload = {
					source_draft_id: draft.id,
					source_draft_version: draft.draft_version,
					to: toEmailListValue(recipients.to),
					cc: toEmailListValue(recipients.cc),
					bcc: toEmailListValue(recipients.bcc),
					from,
					subject: draft.subject || "(no subject)",
					html: draft.body || "",
					attachments: attachmentPolicy.refs,
				};
				const emailData = { ...sendPayload, idempotency_key: draftSendIdentityRef.current.keyFor(sendPayload) };
				// A reply draft goes through the reply route; only an original that no longer exists sends it as new.
				const sendAsNew = () => sendEmailMut.mutateAsync({ mailboxId, email: emailData });
				const result = draft.in_reply_to
					? await replyMut.mutateAsync({ mailboxId, emailId: answeredBy(draft)?.id ?? draft.in_reply_to, email: emailData }).catch((error: unknown) => {
							if (error instanceof ApiError && error.status === 404) return sendAsNew();
							throw error;
						})
					: await sendAsNew();
				return { result, attachmentPolicy };
			};

			let { result, attachmentPolicy } = await enqueueDraft(target);
			let enqueuePlan = planComposeEnqueueResult(result);
			if (enqueuePlan.action === "renew_revision_and_resend") {
				target = await saveDraftMut.mutateAsync({
					mailboxId,
					draft: {
						to: target.recipient ?? "",
						cc: target.cc ?? "",
						bcc: target.bcc ?? "",
						subject: target.subject,
						body: target.body || "",
						in_reply_to: target.in_reply_to || undefined,
						thread_id: target.thread_id || undefined,
						draft_id: target.id,
						draft_version: target.draft_version,
						attachments: attachmentPolicy.refs,
					},
				});
				draftSendIdentityRef.current.reset();
				({ result, attachmentPolicy } = await enqueueDraft(target));
				enqueuePlan = planComposeEnqueueResult(result);
			}
			if (enqueuePlan.action !== "finish") {
				toastManager.add({
					title: enqueuePlan.action === "block" ? enqueuePlan.message : "An earlier send of this draft is still going. Check the Outbox before sending again.",
					variant: "error",
				});
				return;
			}
			// Handed to the mailbox-level watcher: this panel closes when sending from Drafts and cannot see the delivery settle.
			trackSend({
				deliveryId: result.deliveryId,
				emailId: result.id,
				mailboxId,
				undoUntil: result.undoUntil,
				scheduledFor: result.scheduledFor ?? undefined,
				title: enqueuePlan.title,
				canUndo: enqueuePlan.canUndo,
			});
			if (isDraftFolder) closePanel();
		} catch (error) {
			notice.failed("Couldn't send the draft", error);
		} finally {
			setIsSending(false);
		}
	};

	keyAnswerRef.current = showsReplyActions && !latestTrust.unsafe ? (command) => {
		if (command === "reply") answer(latest, "reply");
		else if (command === "reply-all" && !replyAllTrust.unsafe) answer(replyAllTo ?? latest, "reply-all");
		else if (command === "forward" && canForwardLatest) answer(latest, "forward");
	} : null;

	const hasThread = allMessages.length > 1;
	// A long conversation shows its first message and its last three; the ones between fold into one row until asked for.
	const folded = new Set(
		unfolded
			? []
			: shownMessages.slice(1, -3).filter((message) => !expandedMessages.has(message.id) && !draftMessageIds.has(message.id)).map((message) => message.id),
	);
	if (folded.size < 2) folded.clear();
	// One bar: Done, Later and Reply as buttons (Reply first under a phone's thumb), everything else under ⋯.
	const triages = !isDraftFolder && !isOutboxFolder;
	const replies = showsReplyActions && !latestTrust.unsafe;
	const reply: ToolbarAction | false = replies && { key: "reply", label: "Reply", keyName: "R", icon: <ArrowBendUpLeftIcon size={18} className="rtl:-scale-x-100" />, onClick: () => answer(latest, "reply") };
	const bar: (ToolbarAction | false)[] = [
		phone && reply,
		triages && (isTrash
			? { key: "restore", label: "Restore", icon: <ArrowCounterClockwiseIcon size={18} />, onClick: restore }
			: TO_INBOX.has(folderId) ? { key: "inbox", label: "Move to Inbox", icon: <TrayIcon size={18} />, onClick: () => leave("inbox", "Moved to Inbox") }
			// Our own mail opened from the Inbox is a Waiting on Them conversation: Done takes it off that list too.
			: (!NO_ARCHIVE.has(folderId) || (folderId === Folders.SENT && location.pathname.startsWith("/inbox"))) && { key: "done", label: "Done", keyName: "E", icon: <CheckIcon size={18} />, onClick: () => leave("archive", "Done") }),
		triages && !NO_LATER.has(folderId) && { key: "later", label: "Later", keyName: "H", icon: <ClockIcon size={18} />, onClick: () => setIsLaterOpen(true) },
		!phone && reply,
	];
	const menu: (PanelMenuItem | false)[] = [
		replies && Boolean(threadHasOthers) && replyAllTrust.checked && !replyAllTrust.unsafe && { key: "reply-all", label: "Reply all", icon: <ArrowBendDoubleUpLeftIcon size={16} className="rtl:-scale-x-100" />, onSelect: () => answer(replyAllTo ?? latest, "reply-all") },
		replies && { key: "forward", label: "Forward", icon: <ArrowBendUpRightIcon size={16} className="rtl:-scale-x-100" />, onSelect: () => answer(latest, "forward") },
		triages && { key: "read", label: email.read ? "Mark unread" : "Mark read", icon: email.read ? <EnvelopeSimpleIcon size={16} /> : <EnvelopeOpenIcon size={16} />, onSelect: toggleRead },
		triages && !isSelf(latest) && folderId !== Folders.JUNK && latestTrust.trust !== "reported" && { key: "phishing", label: "Report phishing", icon: <WarningOctagonIcon size={16} />, onSelect: reportLatest },
		triages && !isTrash && { key: "trash", label: "Move to Trash", icon: <TrashIcon size={16} />, onSelect: () => leave("trash", "Moved to Trash") },
		!phone && { key: "shortcuts", label: "Keyboard shortcuts", icon: <KeyboardIcon size={16} />, onSelect: () => window.dispatchEvent(new CustomEvent<MailCommand>(MAIL_COMMAND_EVENT, { detail: "show-shortcuts" })) },
	];
	const header = <EmailPanelHeader
		subject={email.subject}
		onBack={phone ? closePanel : undefined}
		presence={isShared ? teammateLines(presence, activity, nameOf) : []}
		lastReply={lastReply}
		pinned={phone && isInlineComposing}
		settling={holdsThread}
	/>;

	return (
		<div className="flex h-full min-w-0 flex-col">
			{phone && header}
			<EmailPanelToolbar onClose={closePanel} label={isOutboxFolder ? "Delivery Details" : undefined} actions={bar.filter((action) => action !== false)} more={menu.filter((item) => item !== false)} composing={isInlineComposing} />

			{isOutboxFolder && outboundDelivery && (
				<div className="border-b border-kumo-line bg-kumo-tint px-4 py-3 md:px-6">
					<OutboundDeliveryActions mailboxId={mailboxId} delivery={outboundDelivery} />
				</div>
			)}

			{/* The inline reply's foot is sticky: the scroll padding keeps the line being typed above it. */}
			<div ref={conversationScrollRef} className={`flex min-h-0 flex-1 flex-col overflow-y-auto [&>*]:shrink-0 ${isInlineComposing ? "scroll-pb-40" : ""}`}>
				{!phone && header}
				{holdsThread && <ThreadSkeleton />}
				{!holdsThread && showsBrief && conversationId && (
					<ConversationBrief
						key={conversationId}
						mailboxId={mailboxId}
						conversationId={conversationId}
						latestMessageId={newestAnswerableId}
						messages={answerable.map((message) => ({ id: message.id, sender: message.sender_name || message.sender }))}
						onCite={(messageId) => {
							pendingMessageFocusRef.current = messageId;
							revealOnlyRef.current = false;
							setUnfolded(true);
							setExpandedMessages((current) => new Set(current).add(messageId));
						}}
						onNextStep={() => { if (!latestTrust.unsafe) replyTo(latest, "reply", "reply"); }}
					/>
				)}
				<div ref={messagesRef} className={`mt-2 border-t border-kumo-line ${holdsThread ? "invisible h-0 overflow-hidden" : ""}`}>
					{shownMessages.map((message, index) => {
						if (folded.has(message.id)) {
							return folded.values().next().value === message.id && (
								<button
									key="earlier"
									type="button"
									onClick={() => setUnfolded(true)}
									className="flex w-full items-center gap-3 border-b border-kumo-line py-2.5 ps-4 text-start text-sm font-medium text-kumo-default hover:bg-kumo-tint focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-kumo-ring md:ps-6"
								>
									<span className="grid size-8 shrink-0 place-items-center rounded-full border border-kumo-line text-kumo-subtle"><ArrowsVerticalIcon size={16} /></span>
									{folded.size} earlier messages
								</button>
							);
						}
						const isDraft = draftMessageIds.has(message.id);
						const canAnswer = !isDraftFolder && !isOutboxFolder && answerable.includes(message);
						const sentByUs = isSelf(message) && !isDraft;
						return (
							<ThreadMessage
								key={message.id}
								email={message}
								mailboxId={mailboxId}
								isSelf={isSelf(message)}
								isLast={index === shownMessages.length - 1}
								isSoleMessage={!hasThread}
								isDraft={isDraft}
								isSending={isDraft && isSending}
								isExpanded={expandedMessages.has(message.id)}
								onToggleExpand={() => {
									if (expandedMessages.has(message.id)) {
										setReadingId((current) => current === message.id ? null : current);
									}
									setExpandedMessages((previous) => {
										const next = new Set(previous);
										if (!next.delete(message.id)) next.add(message.id);
										return next;
									});
								}}
								onSendDraft={isDraft ? () => void handleSendDraft(message) : undefined}
								onEditDraft={isDraft ? () => handleEditDraft(message) : undefined}
								onDeleteDraft={isDraft ? () => handleDeleteDraft(message) : undefined}
								onViewSource={() => setSourceViewEmail(message)}
								onAction={canAnswer ? (action) => answer(message, action) : undefined}
								onActivate={canAnswer ? () => setReadingId(message.id) : undefined}
								onReported={closePanel}
								onFixDelivery={sentByUs ? fixDelivery(message) : undefined}
								bodyState={externalBodyQueriesById.get(message.id)}
								sent={leftAt.has(message.id)}
							/>
						);
					})}
				</div>
				{/* The one composer renders itself here, from under the last message down to the pane's foot, so its Send row
				    sits at the bottom whether the conversation is short or long. It is held by its top: what grows inside it
				    (a draft arriving, a notice over Send) grows downward and never moves From or the line being read. */}
				<div id={INLINE_COMPOSE_HOST_ID} data-subject={email.subject} className="flex flex-1 flex-col" />
			</div>
			{/* A reply being sent says so at the conversation's foot, with its Undo: in sight however far up the reader is, and
			    floating over the messages, so its coming and going moves nothing. Above the list's foot; a composer's top edge is the conversation's foot while one is open. */}
			{conversationId && <ToastSlot rank={2.5} place={conversationId} />}
			<ToastSlot rank={1} />
			<EmailPanelDialogs
				sourceViewEmail={sourceViewEmail}
				onCloseSource={() => setSourceViewEmail(null)}
			/>

			{isLaterOpen && (
				<LaterDialog mailboxId={mailboxId} target={target} open onOpenChange={setIsLaterOpen} onDone={closePanel} />
			)}
		</div>
	);
}

function PanelFrame({ onClose, children }: { onClose(): void; children: ReactNode }) {
	return (
		<div className="flex h-full min-w-0 flex-col">
			{useIsPhone() ? <div className="shrink-0 p-1"><BackButton onClick={onClose} /></div> : <EmailPanelToolbar onClose={onClose} />}
			<div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
		</div>
	);
}

