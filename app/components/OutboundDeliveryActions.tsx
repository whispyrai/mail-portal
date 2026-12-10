import { useEffect, useState } from "react";
import { Tooltip, useKumoToastManager } from "@cloudflare/kumo";
import { ArrowClockwiseIcon, XCircleIcon } from "@phosphor-icons/react";
import { useConfirm } from "~/components/ui/Confirm";
import { failureReason } from "~/components/ui/notice";
import { outboundDeliveryAction } from "~/lib/outbound-delivery-actions";
import { explainFailedDelivery } from "../../shared/delivery-failure";
import {
	useCancelOutboundDelivery,
	useRetryOutboundDelivery,
} from "~/queries/emails";
import type { OutboundDelivery } from "~/types";

interface OutboundDeliveryActionsProps {
	mailboxId: string;
	delivery: OutboundDelivery;
	compact?: boolean;
}

export default function OutboundDeliveryActions({
	mailboxId,
	delivery,
	compact = false,
}: OutboundDeliveryActionsProps) {
	const toastManager = useKumoToastManager();
	const ask = useConfirm();
	const cancelMutation = useCancelOutboundDelivery();
	const retryMutation = useRetryOutboundDelivery();
	const [actionError, setActionError] = useState<string | null>(null);
	const action = outboundDeliveryAction(
		delivery.status,
		delivery.cancelRecoveryPending,
		delivery.storageIntegrityCode,
		delivery.lastErrorCode,
	);
	const isPending = cancelMutation.isPending || retryMutation.isPending;

	useEffect(() => {
		setActionError(null);
	}, [delivery.id, delivery.status]);

	const onError = (error: unknown) => {
		const message = failureReason(error);
		setActionError(message);
		toastManager.add({ title: message, variant: "error" });
	};
	const retry = () =>
		retryMutation
			.mutateAsync({
				mailboxId,
				deliveryId: delivery.id,
				acknowledgeDuplicateRisk: Boolean(action?.requiresDuplicateRiskConfirmation),
			})
			.then(() => toastManager.add({ title: "Retrying send" }));

	const performAction = () => {
		if (!action || isPending) return;
		setActionError(null);
		if (action.kind === "cancel") {
			cancelMutation.mutate(
				{ mailboxId, deliveryId: delivery.id },
				{
					onSuccess: (result) =>
						toastManager.add({
							title: result.retryCancellationRestored
								? "Retry cancelled; previous delivery state restored"
								: "Send cancelled",
						}),
					onError,
				},
			);
			return;
		}
		if (action.requiresDuplicateRiskConfirmation) {
			ask({
				title: "Retry Anyway?",
				description: "This email may already have gone out. Retrying could send it twice.",
				confirmLabel: "Retry anyway",
				action: retry,
			});
			return;
		}
		retry().catch(onError);
	};

	const failure = ["failed", "bounced", "unknown"].includes(delivery.status)
		? explainFailedDelivery(delivery).reason
		: null;
	const compactActionLabel = action?.kind === "cancel"
		? "Cancel"
		: action?.requiresDuplicateRiskConfirmation
			? "Retry anyway"
			: "Retry";
	return (
		<div
			className={`flex min-w-0 ${compact ? "max-w-full flex-col items-end gap-1 sm:flex-row sm:items-center" : "items-center justify-between gap-3"}`}
			onClick={(event) => event.stopPropagation()}
			onKeyDown={(event) => event.stopPropagation()}
			aria-busy={isPending}
		>
			<span role="status" aria-live="polite" className="sr-only">
				Delivery state: {deliveryStateLabel(delivery)}
				{isPending ? `; ${action?.label ?? "Action"} in progress` : ""}
			</span>
			<div className={`min-w-0 ${compact ? "max-w-40 text-end" : "flex-1"}`}>
				<span className={compact ? "sr-only" : "text-sm font-medium text-kumo-default"}>
					Delivery state: {deliveryStateLabel(delivery)}
				</span>
				{compact && !failure && (
					<p aria-hidden="true" className="truncate text-xs text-kumo-subtle">
						{delivery.status === "queued" && delivery.scheduledFor ? "Scheduled" : delivery.status === "retrying" ? "Trying again" : "Sending"}
					</p>
				)}
				{failure && (
					<Tooltip content={failure} asChild>
						<p className="truncate text-xs text-kumo-danger">
							{failure}
						</p>
					</Tooltip>
				)}
				{actionError && (
					<p role="alert" className="text-xs font-medium text-kumo-danger">
						{actionError}
					</p>
				)}
			</div>
			{action && (
				<button
					type="button"
					onClick={performAction}
					disabled={isPending}
					className="inline-flex min-h-8 shrink-0 items-center justify-center gap-1.5 rounded-md border border-kumo-line bg-kumo-elevated px-3 text-xs font-semibold text-kumo-default shadow-sm transition-colors hover:bg-kumo-tint focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-brand disabled:cursor-wait disabled:opacity-60 motion-reduce:transition-none"
				>
					{action.kind === "cancel" ? (
						<XCircleIcon size={15} />
					) : (
						<ArrowClockwiseIcon size={15} />
					)}
					{isPending
						? action.kind === "cancel"
							? "Cancelling…"
							: "Retrying…"
						: compact
							? compactActionLabel
							: action.label}
				</button>
			)}
		</div>
	);
}

function deliveryStateLabel(delivery: OutboundDelivery): string {
	if (delivery.status === "queued" && delivery.scheduledFor) return "Scheduled";
	return {
		queued: "Sending, cancellation available",
		sending: "Sending",
		retrying: "Automatic retry in progress",
		sent: "Sent",
		bounced: "Bounced",
		failed: "Failed",
		unknown: "Delivery uncertain",
		cancelled: "Cancelled",
	}[delivery.status];
}
