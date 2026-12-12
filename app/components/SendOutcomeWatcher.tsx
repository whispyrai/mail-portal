// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import { useKumoToastManager } from "@cloudflare/kumo";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { Folders } from "shared/folders";
import { mailApi } from "../../shared/mail-api.ts";
import api from "~/services/api";
import { queryKeys } from "~/queries/keys";
import type { Email } from "~/types";
import { markAnswering, useCancelOutboundDelivery } from "~/queries/emails";
import { useUIStore, type ComposeMode, type PendingSend } from "~/hooks/useUIStore";
import ComposeRecoveryOffer from "~/components/compose/ComposeRecoveryOffer";
import {
	BOUNCE_WATCH_MS,
	canUndoSend,
	DELIVERY_GRACE_MS,
	nextSendCheckMs,
	resolveSendOutcome,
	SEND_OUTCOME_WATCH_MS,
	sendFailureToast,
	sendingTitle,
	sendOutcomeToast,
	sendPendingToast,
	type SendToastCopy,
} from "~/lib/send-outcome";

/**
 * Watches every accepted send through to a truthful outcome, and offers back a message a killed tab left behind.
 *
 * Mounted once at the app root, inside the toast and query providers it needs: the composer closes on acceptance and
 * the mailbox route can unmount mid-send, and either would strand the "Sending…" toast with no owner.
 */
export default function SendOutcomeWatcher() {
	const pendingSends = useUIStore((state) => state.pendingSends);
	return (
		<>
			<ComposeRecoveryOffer />
			{pendingSends.map((send) => (
				<SendWatch key={send.deliveryId} send={send} />
			))}
		</>
	);
}

/**
 * The canceled message comes back as a draft in the composer: inline under its conversation when that is open, and
 * from the mailbox it was sent from, which a reply sent as yourself from a teammate's conversation keeps.
 */
async function reopenDraft(qc: QueryClient, send: PendingSend, draftId: string) {
	const draft = await api.getEmail(send.mailboxId, draftId);
	const threadMailboxId = send.threadMailboxId ?? send.mailboxId;
	const { selectedEmailId, startCompose } = useUIStore.getState();
	const open = selectedEmailId ? qc.getQueryData<Email>(queryKeys.emails.detail(threadMailboxId, selectedEmailId)) : undefined;
	const threadId = open && (open.thread_id ?? open.id);
	const conversation = threadId && (threadId === send.conversationId || threadId === draft.thread_id) ? qc.getQueryData<Email[]>(queryKeys.emails.thread(threadMailboxId, threadId)) : undefined;
	const answers = draft.in_reply_to ?? send.originalEmailId;
	const original = conversation?.find((message) => message.id === answers || message.message_id === answers);
	startCompose({ mode: send.mode ?? (draft.in_reply_to ? "reply" : "new"), originalEmail: original, draftEmail: draft, draftMailboxId: send.mailboxId, correctsEmailId: send.correctsEmailId });
}

/**
 * One send, from "Sending…" with Undo through its 10 seconds, to "Sent" the moment it leaves, and to a failure if
 * it bounces in the minute after. The watch, not its toast, decides when it is over: closing the toast early only
 * means the outcome arrives as a fresh one.
 */
function SendWatch({ send }: { send: PendingSend }) {
	const toastManager = useKumoToastManager();
	const navigate = useNavigate();
	const qc = useQueryClient();
	const resolveSend = useUIStore((state) => state.resolveSend);
	const cancelOutbound = useCancelOutboundDelivery();
	const toastIdRef = useRef<string | null>(null);
	const startedAtRef = useRef(Date.now());
	const sentAtRef = useRef<number | null>(null);
	const finishedRef = useRef(Boolean(send.scheduledFor));
	const [finished, setFinished] = useState(Boolean(send.scheduledFor));
	const [showsUndo, setShowsUndo] = useState(send.canUndo);
	const [, setTick] = useState(0);

	const { data: delivery } = useQuery({
		// Under "outbound", so the change feed's word that a delivery moved refreshes it at once.
		queryKey: ["outbound", send.mailboxId, "send", send.deliveryId],
		queryFn: async () =>
			(await api.listOutboundDeliveries(send.mailboxId, [send.emailId])).deliveries.find(
				(candidate) => candidate.id === send.deliveryId,
			) ?? null,
		enabled: !finished,
		refetchInterval: (query) =>
			nextSendCheckMs({ status: query.state.data?.status, undoUntil: query.state.data?.undoUntil, now: Date.now(), delivered: Boolean(query.state.data?.deliveredAt) }),
		refetchIntervalInBackground: true,
	});
	const status = delivery?.status;
	const undoUntil = delivery?.undoUntil ?? send.undoUntil;
	// When the provider first took the message: "Sent" waits for its delivery, a bounce, or a short grace after this.
	const handedOverAtRef = useRef<number | null>(null);
	if (status === "sent" && handedOverAtRef.current === null) handedOverAtRef.current = Date.now();
	const pendingTitleRef = useRef<string | null>(null);

	// Fix and resend is the answer to a failure: its toast leaves the editor clear.
	const failedRef = useRef(false);
	const fixing = useUIStore((state) => state.isComposing && Boolean(state.composeOptions.highlightRecipient));
	useEffect(() => {
		if (fixing && failedRef.current && toastIdRef.current) toastManager.close(toastIdRef.current);
	}, [fixing]);

	const finish = () => {
		finishedRef.current = true;
		setFinished(true);
		if (!toastIdRef.current) resolveSend(send.deliveryId);
	};

	// The Outbox, Sent, All Inboxes and the conversation say what the toast says, in the same moment.
	const refreshMailbox = () => {
		void qc.invalidateQueries({ queryKey: ["emails", send.mailboxId] });
		if (send.threadMailboxId) void qc.invalidateQueries({ queryKey: ["emails", send.threadMailboxId] });
		void qc.invalidateQueries({ queryKey: ["all-inboxes"] });
		void qc.invalidateQueries({ queryKey: ["outbound", send.mailboxId] });
	};

	// The conversation stops needing a reply the moment it is sent, until Undo or a failure gives the label back.
	const [answering, setAnswering] = useState(Boolean(send.conversationId));
	useEffect(() => (answering && send.conversationId ? markAnswering(send.conversationId) : undefined), [answering]);

	const show = (copy: SendToastCopy) => {
		const content = {
			title: copy.title,
			description: copy.description,
			variant: copy.variant,
			timeout: copy.timeout,
			actions: copy.open
				? [
						{
							children: copy.open === "outbox" ? "Open Outbox" : "Open Message",
							variant: "secondary" as const,
							size: "sm" as const,
							onClick: () => {
								// Acting on the toast is the answer to it: it goes.
								if (toastIdRef.current) toastManager.close(toastIdRef.current);
								navigate(
									copy.open === "outbox"
										? `/mailbox/${encodeURIComponent(send.mailboxId)}/emails/${Folders.OUTBOX}`
										: `/mailbox/${encodeURIComponent(send.mailboxId)}/open/${encodeURIComponent(send.emailId)}`,
								);
							},
						},
					]
				: undefined,
		};
		if (toastIdRef.current) toastManager.update(toastIdRef.current, content);
		else toastIdRef.current = toastManager.add({ ...content, data: { place: send.conversationId }, onClose: onToastClosed });
	};

	// A toast closed by the person, or by its own timer, ends the watch only when there is nothing left to say.
	const onToastClosed = () => {
		toastIdRef.current = null;
		if (finishedRef.current) resolveSend(send.deliveryId);
	};

	useEffect(() => {
		if (toastIdRef.current) return;
		const pending = sendPendingToast(send.scheduledFor, send.undoUntil, Date.now(), send.to);
		pendingTitleRef.current = send.title ?? pending.title;
		toastIdRef.current = toastManager.add({
			title: pendingTitleRef.current,
			timeout: pending.timeout,
			// A reply's send is told at the end of its conversation while that is on screen, the toast foot otherwise.
			data: { place: send.conversationId },
			onClose: onToastClosed,
			actions: send.canUndo
				? [
						{
							children: "Undo",
							variant: "secondary" as const,
							size: "sm" as const,
							onClick: () =>
								cancelOutbound.mutate(
									{ mailboxId: send.mailboxId, deliveryId: send.deliveryId },
									{
										onSuccess: (result) => {
											setAnswering(false);
											refreshMailbox();
											toastManager.add({ title: "Send canceled" });
											if ("recoveredDraftId" in result && typeof result.recoveredDraftId === "string") reopenDraft(qc, send, result.recoveredDraftId).catch(() => toastManager.add({ title: "Your message is back in Drafts." }));
										},
										onError: (error) =>
											toastManager.add({
												title: error instanceof Error ? error.message : "Couldn’t cancel the send",
												variant: "error",
											}),
									},
								),
						},
					]
				: undefined,
		});
		// Mount only: the toast belongs to this send for the life of the watch.
	}, []);

	useEffect(() => {
		if (finished) return;
		const elapsed = Date.now() - startedAtRef.current;
		const handedOverMs = handedOverAtRef.current === null ? 0 : Date.now() - handedOverAtRef.current;
		const outcome = resolveSendOutcome({ status, elapsedMs: elapsed, delivered: Boolean(delivery?.deliveredAt), handedOverMs });
		if (outcome === "pending") {
			if (showsUndo && status && !canUndoSend(status) && toastIdRef.current) {
				toastManager.update(toastIdRef.current, { actions: undefined });
				setShowsUndo(false);
			}
			// The seconds left to Undo count down on the toast, so the wait is never a mystery. The countdown toast ends
			// with its countdown: the outcome ("Sent", or why not) comes as its own toast once the provider answers.
			const title = send.title || send.scheduledFor ? null : sendingTitle(undoUntil, Date.now(), send.to);
			if (title && title !== pendingTitleRef.current && toastIdRef.current) {
				pendingTitleRef.current = title;
				if (title === "Sending…" && send.canUndo) toastManager.close(toastIdRef.current);
				else toastManager.update(toastIdRef.current, { title });
			}
			const nextSecond = title && title !== "Sending…" ? 1000 - ((Date.parse(undoUntil!) - Date.now()) % 1000) + 5 : Number.POSITIVE_INFINITY;
			const graceLeft = handedOverAtRef.current === null ? Number.POSITIVE_INFINITY : DELIVERY_GRACE_MS - handedOverMs;
			// Wake for the next second of the countdown, when the delivery grace ends, or once the watch runs out.
			const timer = setTimeout(() => setTick((tick) => tick + 1), Math.max(0, Math.min(nextSecond, graceLeft, SEND_OUTCOME_WATCH_MS - elapsed)));
			return () => clearTimeout(timer);
		}
		if (outcome === "sent") {
			if (sentAtRef.current === null) {
				sentAtRef.current = Date.now();
				show(sendOutcomeToast("sent", send.to));
				refreshMailbox();
			}
			// A bounce that has not come back within the minute is no longer waited for here.
			const left = sentAtRef.current + BOUNCE_WATCH_MS - Date.now();
			if (left <= 0) {
				finish();
				return;
			}
			const timer = setTimeout(() => setTick((tick) => tick + 1), left);
			return () => clearTimeout(timer);
		}
		if (outcome === "cancelled") {
			setAnswering(false);
			// The Undo confirmation says it; the pending toast goes.
			if (toastIdRef.current) toastManager.close(toastIdRef.current);
			finish();
			return;
		}
		if (outcome === "failed") {
			failedRef.current = true;
			setAnswering(false);
			refreshMailbox();
			// The watch stays with its failure toast until that closes, so Fix and resend can take it away.
			finishedRef.current = true;
			setFinished(true);
			// Said in the conversation's own words: who it missed and why.
			void mailApi
				.deliveryFailure(send.mailboxId, send.emailId)
				.then(({ failure }) => failure, () => null)
				.then((failure) => show(sendFailureToast(failure)));
			return;
		}
		show(sendOutcomeToast(outcome));
		finish();
	});

	return null;
}
