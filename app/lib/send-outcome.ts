// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import type { OutboundDeliveryStatus } from "~/types";
import type { DeliveryFailure } from "../../shared/delivery-failure.ts";
import { formatWallTime } from "./zoned-time.ts";

/**
 * A dispatch runs once the undo window closes, so a truthful outcome normally
 * lands within seconds. Past this cap we stop watching and hand the user to
 * the Outbox rather than claim an outcome we do not have.
 */
export const SEND_OUTCOME_WATCH_MS = 90_000;
/** A bounce comes back after the message left; the watch keeps listening this long after "Sent". */
export const BOUNCE_WATCH_MS = 60_000;
/**
 * The provider takes a message before it reaches the recipient's server, and a bad address bounces within seconds.
 * The toast stays on "Sending…" until the delivery or the bounce is heard, or this long after the hand-over.
 */
export const DELIVERY_GRACE_MS = 12_000;

export type SendOutcome =
	| "pending"
	| "sent"
	| "failed"
	| "unclear"
	| "cancelled"
	| "timeout";

export type ResolvedSendOutcome = Exclude<SendOutcome, "pending" | "cancelled" | "failed">;

export type SendToastCopy = {
	title: string;
	description?: string;
	variant?: "error";
	/** A zero timeout keeps the toast up until the user dismisses it. */
	timeout: number;
	/** Where the toast's one action leads: the Outbox for what never left, the message for a bounce. */
	open?: "outbox" | "message";
};

export function resolveSendOutcome({
	status,
	elapsedMs,
	delivered,
	handedOverMs,
}: {
	status: OutboundDeliveryStatus | undefined;
	elapsedMs: number;
	/** The provider confirmed delivery to the recipient's server. */
	delivered: boolean;
	/** How long ago the watch first saw the provider take the message; 0 until it has. */
	handedOverMs: number;
}): SendOutcome {
	switch (status) {
		case "sent":
			return delivered || handedOverMs >= DELIVERY_GRACE_MS ? "sent" : "pending";
		case "failed":
		case "bounced":
			return "failed";
		case "unknown":
			return "unclear";
		case "cancelled":
			return "cancelled";
		default:
			return elapsedMs >= SEND_OUTCOME_WATCH_MS ? "timeout" : "pending";
	}
}

/**
 * When to ask the server again: the moment the undo window closes (the message leaves then), every second until it
 * is delivered, then every few seconds while a bounce may still come back. `false` once there is nothing to learn.
 */
export function nextSendCheckMs({
	status,
	undoUntil,
	now,
	delivered,
}: {
	status: OutboundDeliveryStatus | undefined;
	undoUntil?: string;
	now: number;
	delivered: boolean;
}): number | false {
	if (status === "sent") return delivered ? 3_000 : 1_000;
	if (status === "failed" || status === "bounced" || status === "unknown" || status === "cancelled") return false;
	const closesAt = undoUntil ? Date.parse(undoUntil) : Number.NaN;
	if (status === "queued" && Number.isFinite(closesAt) && closesAt > now) return Math.max(250, closesAt - now + 300);
	return 1_000;
}

/** Undo is only honoured while the delivery has not been handed to the provider. */
export function canUndoSend(status: OutboundDeliveryStatus | undefined): boolean {
	return status === "queued" || status === "retrying";
}

/** What the Outbox badge counts: sends that never left and need the person. A bounce lives in Sent. */
export function deliveryNeedsAttention(status: OutboundDeliveryStatus): boolean {
	return status === "failed" || status === "unknown";
}

export function countDeliveriesNeedingAttention(deliveries: Array<{ status: OutboundDeliveryStatus }>): number {
	return deliveries.filter((delivery) => deliveryNeedsAttention(delivery.status)).length;
}

export function sendPendingToast(scheduledFor?: string, undoUntil?: string, now = Date.now(), to?: string): SendToastCopy {
	return scheduledFor
		? {
				title: `Scheduled for ${formatWallTime(new Date(scheduledFor))}`,
				timeout: 15_000,
			}
		: { title: sendingTitle(undoUntil, now, to), timeout: 0 };
}

/**
 * While Undo still holds the message it says how long, naming who it goes to, since it can show beside another
 * message being written. Once it leaves, "Sending…" until the provider answers.
 */
export function sendingTitle(undoUntil: string | undefined, now: number, to?: string): string {
	const left = undoUntil ? Math.ceil((Date.parse(undoUntil) - now) / 1000) : 0;
	// "in 9 s" never breaks: a narrow toast wraps before it, never inside it.
	return left > 0 ? `Sending${to ? ` to ${to}` : ""} in\u00a0${left}\u00a0s` : "Sending…";
}

/** What the toast says once the delivery settles without a failure; it names who it went to, since it can show anywhere. */
export function sendOutcomeToast(outcome: ResolvedSendOutcome, to?: string): SendToastCopy {
	switch (outcome) {
		case "sent":
			return { title: to ? `Sent to ${to}` : "Sent", timeout: 6_000 };
		case "unclear":
			return {
				title: "Send status unclear",
				description: "Open the Outbox to check it.",
				variant: "error",
				timeout: 0,
				open: "outbox",
			};
		case "timeout":
			return {
				title: "Still sending",
				description: "It stays in the Outbox until it goes.",
				timeout: 8_000,
				open: "outbox",
			};
	}
}

/** A send that failed or bounced, said the way the conversation says it: who it missed, why, and what to do. */
export function sendFailureToast(failure: Pick<DeliveryFailure, "status" | "recipients" | "reason" | "action"> | null): SendToastCopy {
	const who = failure?.recipients.join(", ");
	return {
		title: failure?.status === "bounced" && who ? `Couldn’t deliver to ${who}` : "Couldn’t send",
		description: failure ? `${failure.reason} ${failure.action}` : "Open the Outbox to see why and send it again.",
		variant: "error",
		timeout: 0,
		open: failure?.status === "bounced" ? "message" : "outbox",
	};
}
