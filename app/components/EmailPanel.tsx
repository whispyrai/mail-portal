// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import { Button, useKumoToastManager } from "@cloudflare/kumo";
import {
	ArrowBendDoubleUpLeftIcon,
	ArrowBendUpLeftIcon,
	ArrowBendUpRightIcon,
	ArrowsVerticalIcon,
	FolderSimpleIcon,
	KeyboardIcon,
	WarningOctagonIcon,
} from "@phosphor-icons/react";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { inFlight } from "../../shared/operation.ts";
import { readMessageClassification } from "../../shared/message-classification.ts";
import { learnOperations, useSendsByEmail } from "~/queries/operations";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { MAIL_COMMAND_EVENT } from "~/components/MailKeyboardController";
import { listOfPath } from "~/lib/mail-path";
import { ACTIONS, actionsFor, commandOf, type Where } from "~/lib/conversation-actions";
import { ActionIcon } from "~/components/ActionIcon";
import type { MailCommand } from "~/lib/mail-keyboard";
import { useLocation, useParams } from "react-router";
import { usePreparedReply } from "~/queries/ai";
import { Folders, getFolderDisplayName, listOfPlace } from "shared/folders";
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
import { planComposeEnqueueResult } from "~/lib/outbound-enqueue-outcome";
import { recipientProblem } from "~/lib/recipient-input";
import { toEmailListValue, toIsoDate } from "~/lib/utils";
import { buildEmailBodyQueryOptions } from "~/queries/email-body";
import { useConversationState, useRun } from "~/queries/conversations";
import { useDiscardDraft, useEmail, useThreadReplies } from "~/queries/emails";
import { useReplyToEmail, useSaveDraft, useSendEmail } from "~/queries/compose";
import { useMailbox, useMailboxes } from "~/queries/mailboxes";
import { useConversationActivity, useConversationPresence, useReportPresence } from "~/queries/presence";
import { useBriefSlot } from "~/queries/ai";
import api from "~/services/api";
import { ApiError } from "~/services/api-request";
import type { Email, Mailbox } from "~/types";
import { ToastSlot } from "~/components/ui/ToastSlot";
import { BACK_TO_LIST, NO_SUBJECT } from "~/lib/concepts";

/** How long a reply that left keeps its quiet "Sent" beside its time. */
const JUST_SENT_MS = 60 * 60_000;

function EmailPanelSkeleton() {
	return (
		<div className="animate-pulse space-y-4 p-5 motion-reduce:animate-none">
			<div className="h-5 w-2/3 rounded bg-kumo-fill" />
			<div className="flex items-center gap-3"><div className="size-8 rounded-full bg-kumo-fill" /><div className="flex-1 space-y-2"><div className="h-3 w-40 rounded bg-kumo-fill" /><div className="h-2.5 w-24 rounded bg-kumo-fill" /></div></div>
			<div className="space-y-2 pt-4"><div className="h-2.5 w-full rounded bg-kumo-fill" /><div className="h-2.5 w-5/6 rounded bg-kumo-fill" /><div className="h-2.5 w-4/6 rounded bg-kumo-fill" /></div>
		</div>
	);
}

/** In the conversation's place while its bodies measure themselves; shown only if that takes a moment. */
function ThreadSkeleton() {
	return (
		<div aria-hidden="true" className="animate-skeleton-late px-4 pt-4 md:px-6"><div className="animate-pulse space-y-3 motion-reduce:animate-none">
			<div className="flex items-center gap-3"><div className="size-8 rounded-full bg-kumo-fill" /><div className="flex-1 space-y-2"><div className="h-3 w-40 rounded bg-kumo-fill" /><div className="h-2.5 w-24 rounded bg-kumo-fill" /></div></div>
			<div className="space-y-2 pt-2"><div className="h-2.5 w-full rounded bg-kumo-fill" /><div className="h-2.5 w-5/6 rounded bg-kumo-fill" /><div className="h-2.5 w-4/6 rounded bg-kumo-fill" /></div>
		</div></div>
	);
}

const NOTHING_SIZED: ReadonlySet<string> = new Set();

export default function EmailPanel({ emailId, folderId: listFolder }: { emailId: string; folderId?: string }) {
	const { mailboxId } = useParams<{ mailboxId: string }>();
	const location = useLocation();
	// Drafts opens a draft by its own id; anywhere else a draft or a send on its way is known by the message itself.
	const folder = listFolder ?? (listOfPath(location.pathname) === "drafts" ? Folders.DRAFT : undefined);
	/** The read that opening this conversation did: Undo of what is done here takes it back too. */
	const openBatch: string | undefined = location.state?.openBatch;
	const emailQuery = useEmail(mailboxId, emailId);
	const email = emailQuery.data;
	// A message with no thread is read as a thread of one, so it carries who wrote it like every other.
	const { data: threadRepliesRaw, isFetched: threadRepliesFetched } = useThreadReplies(mailboxId, email && (email.thread_id ?? email.id));
	const run = useRun();
	const drawn = useConversationState();
	const discardDraftMut = useDiscardDraft();
	const sendEmailMut = useSendEmail();
	const replyMut = useReplyToEmail();
	const saveDraftMut = useSaveDraft();
	const { data: currentMailbox } = useMailbox(mailboxId) as { data?: Mailbox };
	const { data: mailboxes = [] } = useMailboxes();
	const { closePanel, startCompose, isComposing, composeOptions, selectedEmailId, pendingThreadAction, clearThreadAction } = useUIStore();
	const isInlineComposing = isComposing && composeSurface(composeOptions, selectedEmailId) === "inline";
	const toastManager = useKumoToastManager();
	const queryClient = useQueryClient();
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
	const isDraftFolder = folder === Folders.DRAFT || email?.folder_id === Folders.DRAFT;
	const isOutboxFolder = folder === Folders.OUTBOX || email?.folder_id === Folders.OUTBOX;
	const sends = useSendsByEmail(mailboxId);
	const outboxSend = isOutboxFolder && emailId ? sends.get(emailId) : undefined;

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

	// Messages that can be answered: part of the conversation, not a draft, not still sending.
	const answerable = useMemo(
		() => allMessages.filter((message) => !draftMessageIds.has(message.id) && message.folder_id !== Folders.OUTBOX),
		[allMessages, draftMessageIds],
	);
	// What Reply, Reply all, Forward and their keys answer: the message being read (last clicked, focused or typed
	// in), else the newest one.
	const [readingId, setReadingId] = useState<string | null>(null);
	const newest = answerable.at(-1) ?? email;
	const latestSubstantiveReply = newest && readMessageClassification(newest.classification)?.feedback
		? [...answerable].reverse().find((message) => normalizedAddress(message.sender) === normalizedAddress(newest.sender) &&
			!readMessageClassification(message.classification)?.feedback)
		: undefined;
	const latestMessage = answerable.find((message) => message.id === readingId) ?? latestSubstantiveReply ?? newest;
	const replyAllTo = newestReplyAllMessage(answerable, currentMailbox?.email ?? mailboxId ?? "") ?? latestMessage;
	const threadHasOthers = replyAllTo && replyAllRecipientCount(replyAllTo, currentMailbox?.email ?? mailboxId ?? "") > 1;
	const replyAllTrust = useMessageTrust(mailboxId ?? "", replyAllTo, !!replyAllTo && !isSelf(replyAllTo));
	// Phishing is never answered: the bar and its keys stay off for it.
	const latestTrust = useMessageTrust(mailboxId ?? "", latestMessage, !!latestMessage && !isSelf(latestMessage));
	const reportLatest = useReportPhishing(mailboxId ?? "", latestMessage ?? { id: "" }, closePanel);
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
	const undelivered = new Set(ownSent.filter((message) => sends.get(message.id)?.state === "failed").map((message) => message.id));

	// A reply just sent stays in view, open, and says "Sent" once it has left: it never just vanishes with its countdown.
	const sendsHere = allMessages.flatMap((message) => sends.get(message.id) ?? []);
	const leftAt = new Set(sendsHere.filter((send) => send.state === "done" && Date.parse(send.updatedAt) > Date.now() - JUST_SENT_MS).map((send) => send.emailId!));
	const shownSendsRef = useRef(new Set<string>());
	useEffect(() => {
		const fresh = sendsHere.filter(inFlight).map((send) => send.emailId!).filter((id) => !shownSendsRef.current.has(id));
		if (!fresh.length) return;
		for (const id of fresh) shownSendsRef.current.add(id);
		pendingMessageFocusRef.current = fresh.at(-1)!;
		revealOnlyRef.current = true;
		setExpandedMessages((current) => new Set([...current, ...fresh]));
	}, [sendsHere.filter(inFlight).map((send) => send.emailId).join()]);

	const conversationId = email ? (email.conversation_id ?? email.thread_id ?? email.id) : undefined;
	useEffect(() => { if (email) document.title = email.subject || NO_SUBJECT; }, [email?.subject, emailId]);
	// The conversation shows once it is laid out whole: whether it has a Brief is known (its room is kept, or there is
	// none), and every open message's body has its final height. Until then it is drawn out of sight, so nothing that
	// lands later can move what the reader is about to press.
	const showsBrief = !isDraftFolder && !isOutboxFolder && Boolean(conversationId);
	const briefAnswer = useBriefSlot(showsBrief ? mailboxId : undefined, conversationId, newestAnswerableId).data;
	// Decided once per conversation shown: new mail never makes the Brief's room appear or vanish under the reader.
	const [briefSlot, setBriefSlot] = useState<{ id: string; shown: boolean } | null>(null);
	if (conversationId && briefAnswer && briefSlot?.id !== conversationId) setBriefSlot({ id: conversationId, shown: briefAnswer === "shown" });
	const slotKnown = !showsBrief || briefSlot?.id === conversationId;
	const [sized, setSized] = useState<{ id?: string; ids: ReadonlySet<string> }>({ ids: NOTHING_SIZED });
	const sizedIds = sized.id === conversationId ? sized.ids : NOTHING_SIZED;
	const bodySized = (messageId: string) => setSized((current) => {
		if (current.id !== conversationId) return { id: conversationId, ids: new Set([messageId]) };
		return current.ids.has(messageId) ? current : { id: conversationId, ids: new Set(current.ids).add(messageId) };
	});
	const [revealed, setRevealed] = useState<string | null>(null);
	const holdsThread = revealed !== conversationId;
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
						title="This Conversation Moved"
						description="It may be in Trash, or someone on your team moved it."
						action={<Button variant="secondary" onClick={closePanel}>{BACK_TO_LIST}</Button>}
					/>
				</PanelFrame>
			);
		}
		return (
			<PanelFrame onClose={closePanel}>
				<ErrorState title="Conversation Could Not Load" onRetry={() => void emailQuery.refetch()} retrying={emailQuery.isFetching} />
			</PanelFrame>
		);
	}
	if (!email || !mailboxId) {
		keyAnswerRef.current = null;
		return <EmailPanelSkeleton />;
	}

	const latest = latestMessage ?? email;
	// What can be done to the conversation follows where it is now, whichever list opened it.
	const conversation = drawn(mailboxId, email);
	const place = conversation.place ?? "inbox";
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
	const rows = [{ mailboxId, row: email }];
	const back = place === "inbox" && conversation.owed === "them" ? "Back in Waiting on Them" : `Moved back to ${getFolderDisplayName(listOfPlace(place))}`;
	const leave = (action: "done" | "trash" | "inbox") => {
		run({ command: commandOf(action), rows, done: ACTIONS[action].done, undone: back, alsoUndo: openBatch ? [openBatch] : undefined });
		// The row has left the list (run applies it before returning), so the list never shows it going.
		closePanel();
	};
	const toggleRead = () => {
		const read = !conversation.read;
		run({ command: commandOf(read ? "read" : "unread"), rows });
		if (!read) closePanel();
	};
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
					subject: draft.subject,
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
					title: enqueuePlan.action === "block" ? enqueuePlan.message : "An earlier send of this draft is still going. Check Sent before sending again.",
					variant: "error",
				});
				return;
			}
			// This panel closes when sending from Drafts; the send lives on as its operation row.
			if (result.operation) learnOperations(queryClient, mailboxId, [result.operation]);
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

	// The reply being written is the composer, not a message: its autosaved draft never turns a lone message into a thread.
	const hasThread = shownMessages.length > 1;
	// A long conversation shows its first message and its last three; the ones between fold into one row until asked for.
	const folded = new Set(
		unfolded
			? []
			: shownMessages.slice(1, -3).filter((message) => !expandedMessages.has(message.id) && !draftMessageIds.has(message.id)).map((message) => message.id),
	);
	if (folded.size < 2) folded.clear();
	// Every body open on arrival has its height before the conversation shows; one opened later is the reader's doing.
	const openBodies = shownMessages.filter((message) => !folded.has(message.id) && (!hasThread || expandedMessages.has(message.id)));
	if (conversationId && holdsThread && conversationLoaded && slotKnown && openBodies.every((message) => sizedIds.has(message.id))) setRevealed(conversationId);
	// One bar: the conversation's first action (Done, or Move to Inbox where it is not in the Inbox), Later and Reply as
	// buttons (Reply first under a phone's thumb); the rest of the one action set under ⋯.
	const where: Where = isDraftFolder ? "draft" : isOutboxFolder ? "outbox" : place === "inbox" && conversation.owed === "them" ? "waiting" : place;
	const can = new Set(actionsFor(where));
	const readAction = conversation.read ? "unread" : "read";
	const replies = showsReplyActions && !latestTrust.unsafe;
	const reply: ToolbarAction | false = !isDraftFolder && !isOutboxFolder && !isInlineComposing && !latestTrust.unsafe &&
		{ key: "reply", label: "Reply", keyName: "R", icon: <ArrowBendUpLeftIcon size={18} className="rtl:-scale-x-100" />, onClick: () => answer(latest, "reply"), waiting: !conversationLoaded };
	const first = can.has("done") ? "done" : can.has("inbox") ? "inbox" : null;
	const bar: (ToolbarAction | false)[] = [
		phone && reply,
		first !== null && { key: first, label: ACTIONS[first].label, keyName: first === "done" ? "E" : "I", icon: <ActionIcon action={first} size={18} />, onClick: () => leave(first) },
		can.has("later") && { key: "later", label: ACTIONS.later.label, keyName: "H", icon: <ActionIcon action="later" size={18} />, onClick: () => setIsLaterOpen(true) },
		!phone && reply,
	];
	const menu: (PanelMenuItem | false)[] = [
		replies && Boolean(threadHasOthers) && replyAllTrust.checked && !replyAllTrust.unsafe && { key: "reply-all", label: "Reply all", icon: <ArrowBendDoubleUpLeftIcon size={16} className="rtl:-scale-x-100" />, onSelect: () => answer(replyAllTo ?? latest, "reply-all") },
		replies && { key: "forward", label: "Forward", icon: <ArrowBendUpRightIcon size={16} className="rtl:-scale-x-100" />, onSelect: () => answer(latest, "forward") },
		first !== "inbox" && can.has("inbox") && { key: "inbox", label: ACTIONS.inbox.label, icon: <ActionIcon action="inbox" />, onSelect: () => leave("inbox") },
		can.has(readAction) && { key: "read", label: ACTIONS[readAction].label, icon: <ActionIcon action={readAction} />, onSelect: toggleRead },
		can.has(readAction) && !isSelf(latest) && place !== "junk" && place !== "trash" && latestTrust.trust !== "reported" && { key: "phishing", label: "Report phishing", icon: <WarningOctagonIcon size={16} />, onSelect: reportLatest },
		can.has("trash") && { key: "trash", label: ACTIONS.trash.label, icon: <ActionIcon action="trash" />, onSelect: () => leave("trash") },
		!phone && { key: "shortcuts", label: "Keyboard shortcuts", icon: <KeyboardIcon size={16} />, onSelect: () => window.dispatchEvent(new CustomEvent<MailCommand>(MAIL_COMMAND_EVENT, { detail: "show-shortcuts" })) },
	];
	const header = <EmailPanelHeader
		subject={email.subject}
		onBack={phone ? closePanel : undefined}
		presence={isShared ? teammateLines(presence, activity, nameOf) : []}
		lastReply={lastReply}
		pinned={phone && isInlineComposing}
		reservesLine={isShared}
	/>;

	return (
		<div className="flex h-full min-w-0 flex-col">
			{phone && header}
			<EmailPanelToolbar onClose={closePanel} label={isOutboxFolder ? "Delivery Details" : undefined} actions={bar.filter((action) => action !== false)} more={menu.filter((item) => item !== false)} composing={isInlineComposing} />

			{outboxSend && (
				<div className="border-b border-kumo-line bg-kumo-tint px-4 py-3 md:px-6">
					<OutboundDeliveryActions operation={outboxSend} />
				</div>
			)}

			{/* The inline reply's foot is sticky: the scroll padding keeps the line being typed above it. */}
			<div ref={conversationScrollRef} className={`flex min-h-0 flex-1 flex-col overflow-y-auto [&>*]:shrink-0 ${isInlineComposing ? "scroll-pb-40" : ""}`}>
				{!phone && header}
				{holdsThread && <ThreadSkeleton />}
				{!holdsThread && conversationId && briefSlot?.id === conversationId && briefSlot.shown && (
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
					/>
				)}
				<div className={`mt-2 border-t border-kumo-line ${holdsThread ? "invisible h-0 overflow-hidden" : ""}`}>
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
								onSized={() => bodySized(message.id)}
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
				<LaterDialog rows={rows} open onOpenChange={setIsLaterOpen} onDone={closePanel} />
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

