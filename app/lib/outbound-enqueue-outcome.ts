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
	if (result.status === "unknown") {
		return {
			action: "block",
			message:
				"An earlier send has an unknown outcome. Review it in Outbox before explicitly retrying the duplicate risk.",
		};
	}
	if (result.status === "sent") {
		return {
			action: "block",
			message: "This draft revision was already sent. It was not sent again.",
		};
	}
	if (result.status === "bounced") {
		return {
			action: "block",
			message:
				"This draft revision already produced a bounced delivery. Review it before sending again.",
		};
	}
	return {
		action: "block",
		message: `This draft revision already has a ${result.status} delivery. It was not sent again.`,
	};
}
