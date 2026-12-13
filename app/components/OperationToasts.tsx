import { useKumoToastManager } from "@cloudflare/kumo";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { inFlight, type Operation } from "../../shared/operation.ts";
import api from "~/services/api";
import type { Email } from "~/types";
import ComposeRecoveryOffer from "~/components/compose/ComposeRecoveryOffer";
import { failureReason } from "~/components/ui/notice";
import { useUIStore } from "~/hooks/useUIStore";
import { mailboxPath } from "~/lib/mail-path";
import { nextToastTick, operationToast } from "~/lib/operation-copy";
import { operationsKey, useCancelOperation, useOperations, useRetryOperation } from "~/queries/operations";
import { useCurrentActor } from "~/queries/shell";

/** A send or campaign that was already moving when this tab opened is told only if it moved this recently. */
const FRESH_MS = 2 * 60_000;

const keyOf = (operation: Operation) => `${operation.mailboxId}\u0000${operation.id}`;

/**
 * The toasts of the person's own sends and campaigns, each a view of its operation row. Mounted once at the root: the
 * row, not the toast, holds the send, so a reload, another tab or a closed composer changes nothing about it. A toast
 * closed while its operation still moves comes back with the outcome.
 */
export default function OperationToasts() {
	const me = useCurrentActor().data?.id;
	const { data: operations = [] } = useOperations();
	const openedAt = useRef(Date.now());
	const seen = useRef(new Set<string>());
	// An ended toast stays closed until its row moves again (a failure sent again, a delivered send that bounces).
	const [closed, setClosed] = useState<ReadonlyMap<string, string>>(new Map());
	const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
	const shown = operations.filter((operation) => {
		if ((operation.kind !== "send" && operation.kind !== "campaign") || !me || operation.actor.id !== me) return false;
		const key = keyOf(operation);
		if (closed.get(key) === operation.updatedAt) return false;
		if (inFlight(operation)) {
			// A send scheduled for later is told when it is sent, not on every visit; one long stuck is the Outbox's to say.
			const fresh = operation.kind === "campaign" || (!operation.scheduled && Date.parse(operation.updatedAt) > openedAt.current - FRESH_MS)
				|| Date.parse(operation.createdAt) > openedAt.current;
			if (!seen.current.has(key) && !fresh) return false;
			seen.current.add(key);
			return !hidden.has(key);
		}
		return seen.current.has(key);
	});
	return (
		<>
			<ComposeRecoveryOffer />
			{shown.map((operation) => (
				<OperationToast
					key={keyOf(operation)}
					operation={operation}
					onClosed={(ended) => ended
						? setClosed((current) => new Map(current).set(keyOf(operation), operation.updatedAt))
						: setHidden((current) => new Set(current).add(keyOf(operation)))}
				/>
			))}
		</>
	);
}

/**
 * The undone message comes back as a draft in the composer: inline under its conversation when that is open, from
 * the mailbox it was sent from, still linked to the failure it was fixing.
 */
async function reopenDraft(queryClient: QueryClient, operation: Operation, draftId: string, correctsEmailId: string | undefined) {
	const draft = await api.getEmail(operation.mailboxId, draftId);
	const { selectedEmailId, startCompose } = useUIStore.getState();
	const conversation = queryClient.getQueriesData<Email[]>({ queryKey: ["emails"] })
		.find(([key, data]) => key[2] === "thread" && Array.isArray(data) && data.some((message) => message.id === selectedEmailId))?.[1];
	const original = conversation?.find((message) => message.id === draft.in_reply_to || message.message_id === draft.in_reply_to);
	startCompose({ mode: draft.in_reply_to ? "reply" : "new", originalEmail: original, draftEmail: draft, draftMailboxId: operation.mailboxId, correctsEmailId });
}

function OperationToast({ operation, onClosed }: { operation: Operation; onClosed(ended: boolean): void }) {
	const toastManager = useKumoToastManager();
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const cancel = useCancelOperation();
	const retry = useRetryOperation();
	const toastId = useRef<string | null>(null);
	const endedRef = useRef(false);
	const [now, setNow] = useState(Date.now());
	const copy = operationToast(operation, now);
	endedRef.current = copy?.ended ?? true;

	// Fix and resend is the answer to a failure: its toast leaves the editor clear.
	const fixing = useUIStore((state) => state.isComposing && Boolean(state.composeOptions.highlightRecipient));
	useEffect(() => {
		if (fixing && operation.state === "failed" && toastId.current) toastManager.close(toastId.current);
	}, [fixing, operation.state]);

	useEffect(() => {
		const wait = nextToastTick(operation, now);
		if (wait === null) return;
		const timer = window.setTimeout(() => setNow(Date.now()), wait);
		return () => window.clearTimeout(timer);
	}, [operation, now]);

	const undo = () => {
		const corrects = queryClient.getQueryData<Operation[]>(operationsKey)?.find((other) => other.mailboxId === operation.mailboxId && other.resentAs === operation.id)?.emailId ?? undefined;
		cancel.mutate(operation, {
			onSuccess: (result) => {
				if (result.recoveredDraftId) {
					reopenDraft(queryClient, operation, result.recoveredDraftId, corrects).catch(() => toastManager.add({ title: "Your message is back in Drafts." }));
				}
			},
			onError: (error) => toastManager.add({ title: failureReason(error), variant: "error" }),
		});
	};

	const actionFor = (action: NonNullable<typeof copy>["action"]) => {
		if (!action) return undefined;
		const close = () => toastId.current && toastManager.close(toastId.current);
		const run = action === "undo" ? undo
			: action === "retry" ? () => {
				close();
				retry.mutate({ operation }, { onError: (error) => toastManager.add({ title: failureReason(error), variant: "error" }) });
			}
			: action === "stop" ? () => cancel.mutate(operation, { onError: (error) => toastManager.add({ title: failureReason(error), variant: "error" }) })
			: () => {
				close();
				navigate(mailboxPath(operation.mailboxId, "open", operation.emailId!));
			};
		const label = action === "undo" ? "Undo" : action === "retry" ? `Retry ${operation.progress?.failed.toLocaleString() ?? ""}`.trim()
			: action === "stop" ? "Stop Sending" : "Open Message";
		return [{ children: label, variant: "secondary" as const, size: "sm" as const, onClick: run }];
	};

	const fingerprint = copy && JSON.stringify(copy);
	useEffect(() => {
		if (copy === null) {
			if (toastId.current) toastManager.close(toastId.current);
			else onClosed(true);
			return;
		}
		const content = {
			title: copy.title,
			description: copy.description,
			variant: copy.variant,
			timeout: copy.timeout,
			actions: actionFor(copy.action),
		};
		if (toastId.current) toastManager.update(toastId.current, content);
		else {
			toastId.current = toastManager.add({
				...content,
				// A reply's send is told at the end of its conversation while that is on screen, the toast foot otherwise.
				data: copy.ambient ? { ambient: true } : { place: operation.subject.id },
				onClose: () => {
					toastId.current = null;
					onClosed(endedRef.current);
				},
			});
		}
	}, [fingerprint]);

	return null;
}
