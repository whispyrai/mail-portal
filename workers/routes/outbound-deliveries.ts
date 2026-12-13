import type { Context } from "hono";
import { z } from "zod";
import { actorFromSession } from "../lib/activity.ts";
import type { MailboxContext } from "../lib/mailbox.ts";
import { getMailboxStub } from "../lib/email-helpers.ts";

type AppContext = Context<MailboxContext>;

const RetryBody = z.object({
	acknowledgeDuplicateRisk: z.boolean().optional().default(false),
});

function deliveryError(c: AppContext, error: unknown) {
	const name = error instanceof Error ? error.name : "";
	const message = error instanceof Error ? error.message : String(error);
	if (
		name === "OutboundDeliveryNotFoundError" ||
		message.includes("was not found")
	) {
		return c.json({ error: "Outbound delivery not found" }, 404);
	}
	if (
		name === "DuplicateRiskAcknowledgementRequiredError" ||
		message.includes("duplicate-risk acknowledgement")
	) {
		return c.json(
			{
				error:
					"This delivery may already have been accepted. Confirm the duplicate-send risk before retrying.",
				code: "duplicate_risk_acknowledgement_required",
			},
			409,
		);
	}
	if (
		name === "InvalidDeliveryTransitionError" ||
		message.startsWith("Cannot apply")
	) {
		return c.json({ error: message }, 409);
	}
	if (name === "OutboundDeliveryIntegrityError") {
		return c.json(
			{
				error: "This delivery requires audited storage repair before another action is safe.",
				code: "outbound_delivery_record_invalid",
			},
			409,
		);
	}
	if (name === "OutboundDeliveryNotRetryableError") {
		return c.json(
			{
				error:
					"This message cannot be retried safely. Open its saved draft, re-attach the files, and send a new immutable copy.",
				code: "outbound_delivery_requires_rebuild",
			},
			409,
		);
	}
	throw error;
}

/** Undo of one send, by its delivery (which is its operation's id). */
export async function cancelDelivery(c: AppContext, deliveryId: string) {
	try {
		const result = await c.var.mailboxStub.cancelOutboundDelivery(
			deliveryId,
			actorFromSession(c.get("session")),
		);
		// A reply sent from a teammate's conversation leaves it with the send.
		const copiedTo = result.delivery.status === "cancelled" ? await c.var.mailboxStub.teammateReplyCopy(result.delivery.id) : null;
		if (copiedTo) await getMailboxStub(c.env, copiedTo).removeTeammateReply(result.delivery.emailId);
		return c.json({
			delivery: result.delivery,
			operation: await c.var.mailboxStub.getOperation(deliveryId),
			...(result.retryCancellationRestored
				? { retryCancellationRestored: true as const }
				: {}),
			...(result.recoveredDraftId
				? { recoveredDraftId: result.recoveredDraftId }
				: {}),
			...(result.recoveryPending ? { recoveryPending: true as const } : {}),
		});
	} catch (error) {
		return deliveryError(c, error);
	}
}

export async function retryDelivery(c: AppContext, deliveryId: string) {
	const { acknowledgeDuplicateRisk } = RetryBody.parse(await c.req.json().catch(() => ({})));
	try {
		const result = await c.var.mailboxStub.retryOutboundDelivery(
			deliveryId,
			actorFromSession(c.get("session")),
			acknowledgeDuplicateRisk,
		);
		return c.json({
			delivery: result.delivery,
			operation: await c.var.mailboxStub.getOperation(deliveryId),
			...(result.alarmRecoveryPending
				? { recoveryPending: true as const }
				: {}),
		});
	} catch (error) {
		return deliveryError(c, error);
	}
}
