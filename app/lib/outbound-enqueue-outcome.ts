import type { OutboundEnqueueResponse } from "../types";

export type ComposeEnqueuePlan =
	| { action: "finish" }
	| { action: "renew_revision_and_resend" }
	| { action: "block"; message: string };

/** What the composer does with the mailbox's answer to a send; how the send then goes is its operation's to say. */
export function planComposeEnqueueResult(
	result: Pick<OutboundEnqueueResponse, "outcome" | "status">,
): ComposeEnqueuePlan {
	if (result.outcome === "enqueued" || result.outcome === "active_replay") return { action: "finish" };
	if (result.status === "cancelled" || result.status === "failed") {
		return { action: "renew_revision_and_resend" };
	}
	if (result.status === "unknown") return { action: "block", message: "This message may already have gone out. Check Sent before sending it again." };
	if (result.status === "sent") return { action: "block", message: "This message was already sent." };
	if (result.status === "bounced") return { action: "block", message: "This message already bounced. Check the address in Sent before sending it again." };
	return { action: "block", message: "This message is already on its way." };
}
