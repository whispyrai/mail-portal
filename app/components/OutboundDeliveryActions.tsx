import { Tooltip, useKumoToastManager } from "@cloudflare/kumo";
import { ArrowClockwiseIcon, XCircleIcon } from "@phosphor-icons/react";
import type { Operation } from "../../shared/operation.ts";
import { useConfirm } from "~/components/ui/Confirm";
import { failureReason } from "~/components/ui/notice";
import { sendFailure, sendStateLabel } from "~/lib/operation-copy";
import { useCancelOperation, useRetryOperation } from "~/queries/operations";

/**
 * A send still in the Outbox, said from its operation: where it is, why it failed, and the one thing to do (cancel
 * while it waits, retry a failure, retry an unclear send only once the person accepts it may arrive twice).
 */
export default function OutboundDeliveryActions({ operation, compact = false }: { operation: Operation; compact?: boolean }) {
	const toastManager = useKumoToastManager();
	const ask = useConfirm();
	const cancel = useCancelOperation();
	const retry = useRetryOperation();
	const failed = operation.state === "failed" ? sendFailure(operation) : null;
	// A waiting send can be cancelled until the mailbox hands it to the provider, past the toast's Undo too.
	const action = operation.state === "queued" ? "cancel"
		: failed?.unclear ? "retry-anyway"
		: failed && operation.error?.retryable && !operation.resentAs ? "retry"
		: null;
	const pending = cancel.isPending || retry.isPending;
	const onError = (error: unknown) => toastManager.add({ title: failureReason(error), variant: "error" });

	const perform = () => {
		if (!action || pending) return;
		if (action === "cancel") {
			cancel.mutate(operation, { onError });
			return;
		}
		const again = () => retry.mutateAsync({ operation, acknowledgeDuplicateRisk: action === "retry-anyway" }).then(() => undefined);
		if (action === "retry-anyway") {
			ask({
				title: "Retry Anyway?",
				description: "This email may already have gone out. Retrying could send it twice.",
				confirmLabel: "Retry anyway",
				action: again,
			});
			return;
		}
		again().catch(onError);
	};

	const label = action === "cancel" ? "Cancel" : action === "retry-anyway" ? "Retry anyway" : "Retry";
	return (
		<div
			className={`flex min-w-0 ${compact ? "max-w-full flex-col items-end gap-1 sm:flex-row sm:items-center" : "items-center justify-between gap-3"}`}
			onClick={(event) => event.stopPropagation()}
			onKeyDown={(event) => event.stopPropagation()}
			aria-busy={pending}
		>
			<div className={`min-w-0 ${compact ? "max-w-40 text-end" : "flex-1"}`}>
				{failed ? (
					<Tooltip content={failed.reason} asChild>
						<p role="status" className={`truncate text-kumo-danger ${compact ? "text-xs" : "text-sm font-medium"}`}>{failed.reason}</p>
					</Tooltip>
				) : (
					<p role="status" className={compact ? "truncate text-xs text-kumo-subtle" : "text-sm font-medium text-kumo-default"}>{sendStateLabel(operation)}</p>
				)}
			</div>
			{action && (
				<button
					type="button"
					onClick={perform}
					disabled={pending}
					className="inline-flex min-h-8 shrink-0 items-center justify-center gap-1.5 rounded-md border border-kumo-line bg-kumo-elevated px-3 text-xs font-semibold text-kumo-default shadow-sm transition-colors hover:bg-kumo-tint focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-brand disabled:cursor-wait disabled:opacity-60 motion-reduce:transition-none"
				>
					{action === "cancel" ? <XCircleIcon size={15} /> : <ArrowClockwiseIcon size={15} />}
					{pending ? (action === "cancel" ? "Cancelling…" : "Retrying…") : action === "cancel" && !compact ? "Cancel send" : label}
				</button>
			)}
		</div>
	);
}
