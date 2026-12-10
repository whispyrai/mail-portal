import assert from "node:assert/strict";
import test from "node:test";

import {
	canUndoSend,
	countDeliveriesNeedingAttention,
	DELIVERY_GRACE_MS,
	nextSendCheckMs,
	resolveSendOutcome,
	SEND_OUTCOME_WATCH_MS,
	sendFailureToast,
	sendOutcomeToast,
	sendPendingToast,
	sendingTitle,
} from "./send-outcome.ts";

test("the watch outlives the undo window that precedes dispatch", () => {
	assert.ok(SEND_OUTCOME_WATCH_MS > 10_000);
});

test("the next check lands just after the undo window closes, so Sent shows right after it", () => {
	const now = Date.parse("2026-12-08T10:00:00.000Z");
	const undoUntil = "2026-12-08T10:00:10.000Z";
	assert.equal(nextSendCheckMs({ status: "queued", undoUntil, now, delivered: false }), 10_300);
	assert.equal(nextSendCheckMs({ status: "queued", undoUntil, now: now + 9_900, delivered: false }), 400);
	assert.equal(nextSendCheckMs({ status: "queued", undoUntil, now: now + 11_000, delivered: false }), 1_000, "a closed window checks every second");
	assert.equal(nextSendCheckMs({ status: "sending", undoUntil, now, delivered: false }), 1_000);
	assert.equal(nextSendCheckMs({ status: undefined, now, delivered: false }), 1_000);
});

test("after Sent the watch keeps listening for a bounce, and stops once the outcome is final", () => {
	const now = Date.now();
	assert.equal(nextSendCheckMs({ status: "sent", now, delivered: false }), 1_000, "every second until delivery is heard");
	assert.equal(nextSendCheckMs({ status: "sent", now, delivered: true }), 3_000);
	for (const status of ["failed", "bounced", "unknown", "cancelled"] as const) {
		assert.equal(nextSendCheckMs({ status, now, delivered: false }), false, status);
	}
});

test("an accepted delivery stays pending until the provider answers", () => {
	for (const status of ["queued", "sending", "retrying"] as const) {
		assert.equal(
			resolveSendOutcome({ status, elapsedMs: 5_000, delivered: false, handedOverMs: 0 }),
			"pending",
			status,
		);
	}
	assert.equal(
		resolveSendOutcome({ status: undefined, elapsedMs: 0, delivered: false, handedOverMs: 0 }),
		"pending",
	);
});

test("Sent waits for the provider's delivery, a bounce, or the short grace after hand-over", () => {
	assert.equal(resolveSendOutcome({ status: "sent", elapsedMs: 12_000, delivered: false, handedOverMs: 0 }), "pending", "taken, not yet delivered");
	assert.equal(resolveSendOutcome({ status: "sent", elapsedMs: 12_000, delivered: false, handedOverMs: DELIVERY_GRACE_MS - 1 }), "pending");
	assert.equal(resolveSendOutcome({ status: "sent", elapsedMs: 12_000, delivered: true, handedOverMs: 1_000 }), "sent");
	assert.equal(resolveSendOutcome({ status: "sent", elapsedMs: 30_000, delivered: false, handedOverMs: DELIVERY_GRACE_MS }), "sent", "no delivery word at all still ends in Sent");
	assert.equal(resolveSendOutcome({ status: "bounced", elapsedMs: 14_000, delivered: false, handedOverMs: 3_000 }), "failed", "a bounce inside the grace is never preceded by Sent");
});

test("failure states resolve so the outcome is never left implied", () => {
	assert.equal(resolveSendOutcome({ status: "failed", elapsedMs: 12_000, delivered: false, handedOverMs: 0 }), "failed");
	assert.equal(resolveSendOutcome({ status: "bounced", elapsedMs: 12_000, delivered: false, handedOverMs: 0 }), "failed");
	assert.equal(
		resolveSendOutcome({ status: "unknown", elapsedMs: 12_000, delivered: false, handedOverMs: 0 }),
		"unclear",
		"an unknown provider outcome must not be reported as a clean failure",
	);
	assert.equal(
		resolveSendOutcome({ status: "cancelled", elapsedMs: 3_000, delivered: false, handedOverMs: 0 }),
		"cancelled",
	);
});

test("a send with no terminal state inside the watch window times out", () => {
	assert.equal(
		resolveSendOutcome({ status: "queued", elapsedMs: SEND_OUTCOME_WATCH_MS - 1, delivered: false, handedOverMs: 0 }),
		"pending",
	);
	assert.equal(
		resolveSendOutcome({ status: "queued", elapsedMs: SEND_OUTCOME_WATCH_MS, delivered: false, handedOverMs: 0 }),
		"timeout",
	);
	assert.equal(
		resolveSendOutcome({ status: undefined, elapsedMs: SEND_OUTCOME_WATCH_MS, delivered: false, handedOverMs: 0 }),
		"timeout",
	);
});

test("undo is offered only before the delivery leaves for the provider", () => {
	assert.equal(canUndoSend("queued"), true);
	assert.equal(canUndoSend("retrying"), true);
	assert.equal(canUndoSend("sending"), false);
	assert.equal(canUndoSend("sent"), false);
	assert.equal(canUndoSend(undefined), false);
});

test("send copy is specific and never describes a queue", () => {
	assert.equal(sendPendingToast().title, "Sending…");
	assert.equal(sendPendingToast().timeout, 0, "pending must outlive the undo window");
	assert.equal(sendOutcomeToast("sent").title, "Sent");
	assert.equal(sendOutcomeToast("sent", "Sherif and 2 others").title, "Sent to Sherif and 2 others");
	assert.match(sendFailureToast(null).title, /^Couldn’t send/);
	assert.match(sendOutcomeToast("unclear").title, /^Send status unclear/);
	assert.match(sendOutcomeToast("timeout").title, /^Still sending/);
	for (const copy of [
		sendPendingToast(),
		sendOutcomeToast("sent"),
		sendFailureToast(null),
		sendOutcomeToast("unclear"),
		sendOutcomeToast("timeout"),
	]) {
		assert.doesNotMatch(copy.title, /queue/i);
		assert.doesNotMatch(copy.title, /!/);
	}
});

test("unresolved outcomes stay open and route the user to recovery", () => {
	for (const copy of [sendFailureToast(null), sendOutcomeToast("unclear")]) {
		assert.equal(copy.timeout, 0, copy.title);
		assert.equal(copy.open, "outbox", copy.title);
		assert.equal(copy.variant, "error", copy.title);
	}
	assert.equal(sendOutcomeToast("timeout").open, "outbox");
	assert.ok(sendOutcomeToast("timeout").timeout > 0);
	assert.equal(sendOutcomeToast("sent").open, undefined);
	assert.ok(sendOutcomeToast("sent").timeout > 0);
});

test("a scheduled send is announced with its time and settles immediately", () => {
	const copy = sendPendingToast("2026-07-28T12:30:00.000Z");
	assert.match(copy.title, /^Scheduled for /);
	assert.ok(copy.timeout > 0, "a scheduled send has nothing left to watch");
	assert.equal(copy.open, undefined);
});

test("the Outbox badge counts the sends that never left, not a bounce that lives in Sent", () => {
	assert.equal(
		countDeliveriesNeedingAttention([
			{ status: "failed" },
			{ status: "unknown" },
			{ status: "bounced" },
			{ status: "sent" },
			{ status: "queued" },
		]),
		2,
	);
});

test("a bounce names who it missed and why, in the words the conversation uses", () => {
	const copy = sendFailureToast({
		status: "bounced",
		recipients: ["bounce-test@invalid-domain.example"],
		reason: "The domain after the @ doesn't exist.",
		action: "Check the spelling of the address and send again.",
	});
	assert.equal(copy.title, "Couldn’t deliver to bounce-test@invalid-domain.example");
	assert.equal(copy.description, "The domain after the @ doesn't exist. Check the spelling of the address and send again.");
	assert.equal(copy.open, "message", "a bounce was accepted and lives in Sent, so the toast opens the message, not the Outbox");
	assert.equal(
		sendFailureToast({ status: "failed", recipients: ["a@b.co"], reason: "The message could not be sent.", action: "Send it again." }).title,
		"Couldn’t send",
		"a send that never left did not reach the recipient's server, so it is not called a delivery",
	);
});

test("the pending toast counts down to the moment the message leaves, then says Sending…", () => {
	const now = Date.parse("2026-12-09T10:00:00.000Z");
	assert.equal(sendingTitle("2026-12-09T10:00:10.000Z", now), "Sending in\u00a010\u00a0s");
	assert.equal(sendingTitle("2026-12-09T10:00:00.400Z", now), "Sending in\u00a01\u00a0s");
	assert.equal(sendingTitle("2026-12-09T10:00:00.000Z", now), "Sending…");
	assert.equal(sendingTitle(undefined, now), "Sending…");
	assert.equal(sendPendingToast(undefined, "2026-12-09T10:00:04.000Z", now).title, "Sending in\u00a04\u00a0s");
});
