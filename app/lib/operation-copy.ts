import { canUndo, type Operation } from "../../shared/operation.ts";
import { parseRecipientText } from "../../shared/recipient-addresses.ts";
import { explainFailedDelivery, type DeliveryFailureExplanation } from "../../shared/delivery-failure.ts";
import { formatWallTime } from "./zoned-time.ts";

/** What a toast for one operation says and offers; `null` when it has nothing to say (a send undone). */
export type OperationToastCopy = {
	title: string;
	description?: string;
	variant?: "error";
	/** A zero timeout keeps the toast until it is read or the operation moves on. */
	timeout: number;
	action?: "undo" | "retry" | "stop" | "open-message";
	/** A campaign waits at the page's foot rather than over a message being written. */
	ambient?: boolean;
	/** The operation has ended: once the toast closes, there is nothing left to say. */
	ended: boolean;
};

/** Who a send goes to, the way its toast names them: "Mohamed", "a@b.com and 2 others". */
export function sendRecipients(title: string): string {
	const recipients = /[@,<]/.test(title) ? parseRecipientText(title) : [title.trim().split(/\s+/)[0] ?? ""];
	const first = recipients[0] ?? "";
	const others = recipients.length - 1;
	return others > 0 ? `${first} and ${others} ${others === 1 ? "other" : "others"}` : first;
}

/** While Undo holds a send it says how long, naming who it goes to; once it leaves, "Sending…" until the provider answers. */
export function sendingTitle(deadlineAt: string | null, now: number, to: string): string {
	const left = deadlineAt ? Math.ceil((Date.parse(deadlineAt) - now) / 1000) : 0;
	// "in 9 s" never breaks: a narrow toast wraps before it, never inside it.
	return left > 0 ? `Sending${to ? ` to ${to}` : ""} in ${left} s` : "Sending…";
}

const at = (iso: string, now: number) => {
	const date = new Date(iso);
	const time = date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
	return date.toDateString() === new Date(now).toDateString() ? time : `${date.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" })}, ${time}`;
};

/** Why a send failed and what to do, in the words the conversation uses, read from its operation's error. */
export function sendFailure(operation: Pick<Operation, "error">): DeliveryFailureExplanation & { bounced: boolean; unclear: boolean } {
	const code = operation.error?.code ?? "failed";
	const bounced = code.startsWith("bounced:");
	const unclear = code === "unclear";
	return {
		...explainFailedDelivery(
			bounced ? { status: "bounced", lastErrorMessage: code.slice("bounced:".length) } : { status: unclear ? "unknown" : "failed", lastErrorCode: code },
			operation.error?.retryable ?? true,
		),
		bounced,
		unclear,
	};
}

function sendToast(operation: Operation, now: number): OperationToastCopy | null {
	const to = sendRecipients(operation.title);
	switch (operation.state) {
		case "queued":
			if (operation.scheduled && operation.deadlineAt) {
				return { title: `Scheduled for ${formatWallTime(new Date(operation.deadlineAt))}`, timeout: 15_000, action: canUndo(operation, now) ? "undo" : undefined, ended: false };
			}
			return { title: sendingTitle(operation.deadlineAt, now, to), timeout: 0, action: canUndo(operation, now) ? "undo" : undefined, ended: false };
		case "running":
			return { title: "Sending…", timeout: 0, ended: false };
		case "done":
			return { title: to ? `Sent to ${to}` : "Sent", timeout: 6_000, ended: true };
		case "cancelled":
			return { title: "Send canceled", timeout: 6_000, ended: true };
		case "failed": {
			const failure = sendFailure(operation);
			return {
				title: failure.unclear ? "Send status unclear" : failure.bounced && to ? `Couldn’t deliver to ${to}` : "Couldn’t send",
				description: `${failure.reason} ${failure.action}`,
				variant: "error",
				timeout: 0,
				action: "open-message",
				ended: true,
			};
		}
	}
}

function campaignToast(operation: Operation, now: number): OperationToastCopy {
	const { done = 0, total = 0, failed = 0 } = operation.progress ?? {};
	const count = `${done.toLocaleString()} of ${total.toLocaleString()} sent`;
	if (operation.state === "queued" || operation.state === "running") {
		return {
			title: count,
			description: operation.deadlineAt ? `Done around ${at(operation.deadlineAt, now)}.` : undefined,
			timeout: 0,
			action: "stop",
			ambient: true,
			ended: false,
		};
	}
	if (operation.state === "failed") {
		return { title: "Couldn’t send to many people", description: operation.error?.code, variant: "error", timeout: 0, ambient: true, ended: true };
	}
	if (operation.state === "cancelled") {
		return { title: campaignLine(operation), timeout: 15_000, ambient: true, ended: true };
	}
	if (failed === 0) return { title: campaignLine(operation), timeout: 15_000, ambient: true, ended: true };
	return {
		title: campaignLine(operation),
		description: "Retry sends the failed ones again.",
		variant: "error",
		timeout: 0,
		action: "retry",
		ambient: true,
		ended: true,
	};
}

/** The toast an operation shows, read from its row and the clock; it owns nothing. */
export function operationToast(operation: Operation, now: number): OperationToastCopy | null {
	if (operation.kind === "send") return sendToast(operation, now);
	if (operation.kind === "campaign") return campaignToast(operation, now);
	return null;
}

/** When the toast's words next change on their own: the next second of an Undo countdown, or when Undo closes. */
export function nextToastTick(operation: Operation, now: number): number | null {
	if (operation.kind !== "send" || operation.state !== "queued" || operation.scheduled || !operation.deadlineAt) return null;
	const left = Date.parse(operation.deadlineAt) - now;
	return left > 0 ? (left % 1000) + 5 : null;
}

/** A send's state on its row in Sent and in its conversation, in a word. */
export function sendStateLabel(operation: Operation): string {
	if (operation.state === "queued" || operation.state === "running") return operation.scheduled ? "Scheduled" : "Sending";
	if (operation.state === "done") return "Sent";
	if (operation.state === "cancelled") return "Canceled";
	return sendFailure(operation).unclear ? "Not confirmed" : "Couldn’t deliver";
}

/** A campaign's line on its row: "Sending 40 of 75" while copies go, then how it ended ("Sent to 40 of 75, stopped"). */
export function campaignLine(operation: Operation): string {
	const { done = 0, total = 0, failed = 0 } = operation.progress ?? {};
	if (operation.state === "queued" || operation.state === "running") return `Sending ${done.toLocaleString()} of ${total.toLocaleString()}`;
	if (operation.state === "cancelled") return `Sent to ${done.toLocaleString()} of ${total.toLocaleString()}, stopped`;
	const people = `${done.toLocaleString()} ${done === 1 ? "person" : "people"}`;
	return `Sent to ${people}${failed > 0 ? ` · ${failed.toLocaleString()} couldn't be delivered` : ""}`;
}
