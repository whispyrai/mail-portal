import assert from "node:assert/strict";
import test from "node:test";
import { planComposeEnqueueResult } from "./outbound-enqueue-outcome.ts";

test("Undo then reopen then Send creates a new draft revision before a new delivery", () => {
	assert.deepEqual(
		planComposeEnqueueResult({
			outcome: "terminal_replay",
			status: "cancelled",
		}),
		{ action: "renew_revision_and_resend" },
	);
});

test("a definitive failed replay renews safely but an unknown replay remains blocked", () => {
	assert.deepEqual(
		planComposeEnqueueResult({
			outcome: "terminal_replay",
			status: "failed",
		}),
		{ action: "renew_revision_and_resend" },
	);
	assert.deepEqual(
		planComposeEnqueueResult({
			outcome: "terminal_replay",
			status: "unknown",
		}),
		{
			action: "block",
			message: "This message may already have gone out. Check Sent before sending it again.",
		},
	);
});

test("active replays finish (the send's operation tells how it goes) while sent or bounced terminal replays stay open", () => {
	assert.deepEqual(
		planComposeEnqueueResult({ outcome: "active_replay", status: "retrying" }),
		{ action: "finish" },
	);
	assert.deepEqual(
		planComposeEnqueueResult({ outcome: "terminal_replay", status: "sent" }),
		{
			action: "block",
			message: "This message was already sent.",
		},
	);
	assert.deepEqual(
		planComposeEnqueueResult({ outcome: "terminal_replay", status: "bounced" }),
		{
			action: "block",
			message: "This message already bounced. Check the address in Sent before sending it again.",
		},
	);
});

test("an accepted send closes the composer; Undo is the operation's to offer, not the plan's", () => {
	assert.deepEqual(planComposeEnqueueResult({ outcome: "enqueued", status: "queued" }), { action: "finish" });
	assert.deepEqual(planComposeEnqueueResult({ outcome: "active_replay", status: "sending" }), { action: "finish" });
});

test("replay copy never describes a queue the user cannot see", () => {
	for (const status of ["queued", "sending", "retrying", "sent"] as const) {
		const plan = planComposeEnqueueResult({
			outcome: status === "sent" ? "terminal_replay" : "active_replay",
			status,
		});
		assert.doesNotMatch(JSON.stringify(plan), /queue/i, status);
	}
});
