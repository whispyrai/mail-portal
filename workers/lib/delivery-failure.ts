import type { DeliveryFailure } from "../../shared/delivery-failure.ts";
import { canRetryFailedDelivery, type OutboundDeliveryRecord } from "./outbound-delivery-contract.ts";

type Explained = Pick<DeliveryFailure, "reason" | "action" | "fix">;

const BY_CODE: Record<string, Explained> = {
	ses_bounce: { reason: "The recipient's mail server refused the message.", action: "Check the address for a typo, or reach them another way.", fix: "edit" },
	mailbox_does_not_exist: { reason: "That address does not exist.", action: "Correct the address and send again.", fix: "edit" },
	mailbox_hourly_send_limit: { reason: "This mailbox reached its hourly sending limit.", action: "Send again in an hour.", fix: "resend" },
	mailbox_daily_send_limit: { reason: "This mailbox reached its daily sending limit.", action: "Send again tomorrow.", fix: "resend" },
	throttled: { reason: "The mail service asked us to slow down.", action: "Send again in a few minutes.", fix: "resend" },
	provider_rejected: { reason: "The mail service refused the message.", action: "Check the recipients and attachments, then send again.", fix: "edit" },
	transport_ambiguous: { reason: "We could not confirm whether the message left.", action: "Ask the recipient whether it arrived before sending again.", fix: "wait" },
	invalid_success_response: { reason: "We could not confirm whether the message left.", action: "Ask the recipient whether it arrived before sending again.", fix: "wait" },
};

const ATTACHMENT: Explained = { reason: "An attachment could not be read back as it was when you sent.", action: "Attach the file again and send.", fix: "edit" };

/** The plain account of one failed, bounced or unconfirmed delivery. */
export function explainDeliveryFailure(delivery: OutboundDeliveryRecord): Explained {
	const code = delivery.lastErrorCode ?? "";
	if (BY_CODE[code]) return BY_CODE[code];
	if (code.startsWith("attachment_")) return ATTACHMENT;
	if (delivery.status === "bounced") return BY_CODE.ses_bounce!;
	if (delivery.status === "unknown") return BY_CODE.transport_ambiguous!;
	return canRetryFailedDelivery(code)
		? { reason: "The message could not be sent.", action: "Send it again.", fix: "resend" }
		: { reason: "The message could not be prepared for sending.", action: "Open it as a draft, check it and send again.", fix: "edit" };
}
