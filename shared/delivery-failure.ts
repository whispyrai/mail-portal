/** Why a sent message did not reach someone, in plain words, with the one thing to do about it. */
export interface DeliveryFailure {
	deliveryId: string;
	emailId: string;
	status: "bounced" | "failed" | "unknown";
	recipients: string[];
	reason: string;
	action: string;
	/** "resend" when Fix and resend can retry this delivery as it is; "edit" when the message must change first. */
	fix: "resend" | "edit" | "wait";
	failedAt: string | null;
}

export type DeliveryFailureExplanation = Pick<DeliveryFailure, "reason" | "action" | "fix">;

/** What the recipient's side said about a bounce, read from the provider's bounce report. */
export type BounceDetail = "domain_not_found" | "mailbox_not_found" | "mailbox_full" | "suppressed" | "refused";

const BOUNCES: Record<BounceDetail, DeliveryFailureExplanation> = {
	domain_not_found: { reason: "The domain after the @ doesn't exist.", action: "Check the spelling of the address and send again.", fix: "edit" },
	mailbox_not_found: { reason: "That address doesn't exist.", action: "Check the spelling of the address and send again.", fix: "edit" },
	mailbox_full: { reason: "Their mailbox is full.", action: "Send again later, or reach them another way.", fix: "resend" },
	suppressed: { reason: "Mail to that address bounced before, so it was not sent.", action: "Check the address, or reach them another way.", fix: "edit" },
	refused: { reason: "Their mail server refused the message.", action: "Check the address for a typo, or reach them another way.", fix: "edit" },
};

const BY_CODE: Record<string, DeliveryFailureExplanation> = {
	mailbox_does_not_exist: BOUNCES.mailbox_not_found,
	mailbox_hourly_send_limit: { reason: "This mailbox reached its hourly sending limit.", action: "Send again in an hour.", fix: "resend" },
	mailbox_daily_send_limit: { reason: "This mailbox reached its daily sending limit.", action: "Send again tomorrow.", fix: "resend" },
	throttled: { reason: "Too many messages went out at once.", action: "Send again in a few minutes.", fix: "resend" },
	provider_rejected: { reason: "The message was refused before it left.", action: "Check the recipients and attachments, then send again.", fix: "edit" },
	transport_ambiguous: { reason: "It isn't certain the message left.", action: "Ask the recipient whether it arrived before sending again.", fix: "wait" },
	invalid_success_response: { reason: "It isn't certain the message left.", action: "Ask the recipient whether it arrived before sending again.", fix: "wait" },
	authorization_revoked: { reason: "You no longer have access to this mailbox.", action: "Ask an admin for access, then send again.", fix: "edit" },
};

const ATTACHMENT: DeliveryFailureExplanation = { reason: "An attachment could not be read back as it was when you sent.", action: "Attach the file again and send.", fix: "edit" };
const RESEND: DeliveryFailureExplanation = { reason: "The message could not be sent.", action: "Send it again.", fix: "resend" };
const PREPARE: DeliveryFailureExplanation = { reason: "The message could not be prepared for sending.", action: "Open it as a draft, check it and send again.", fix: "edit" };

/** A bounce report's words, to the one plain kind of bounce they describe. */
export function bounceDetail(report: { bounceType?: unknown; bounceSubType?: unknown; statuses?: unknown[]; diagnostics?: unknown[] }): BounceDetail {
	const subType = String(report.bounceSubType ?? "").toLowerCase();
	const statuses = (report.statuses ?? []).map(String);
	const said = (report.diagnostics ?? []).map(String).join(" ");
	if (subType === "suppressed" || subType === "onaccountsuppressionlist") return "suppressed";
	if (subType === "mailboxfull" || statuses.some((status) => /^[45]\.2\.2$/.test(status))) return "mailbox_full";
	if (statuses.some((status) => /^5\.(1\.2|4\.4)$/.test(status)) || /host or domain name not found|domain (?:not found|does ?n[o']t exist)|nxdomain|no mx record/i.test(said)) {
		return "domain_not_found";
	}
	if (subType === "noemail" || statuses.some((status) => /^5\.1\.[01]$/.test(status)) || /user unknown|no such (?:user|mailbox|recipient)|does ?n[o']t exist|address rejected|unknown (?:user|recipient)/i.test(said)) {
		return "mailbox_not_found";
	}
	return "refused";
}

const isBounceDetail = (value: string | undefined): value is BounceDetail => Boolean(value && value in BOUNCES);

/**
 * The plain account of one failed, bounced or unconfirmed delivery. A bounce carries what the other side said in
 * `lastErrorMessage`; `retryable` is the worker's own judgement of a local failure.
 */
export function explainFailedDelivery(
	delivery: { status: string; lastErrorCode?: string | null; lastErrorMessage?: string | null },
	retryable = true,
): DeliveryFailureExplanation {
	const code = delivery.lastErrorCode ?? "";
	if (delivery.status === "bounced" || code === "ses_bounce") {
		return BOUNCES[isBounceDetail(delivery.lastErrorMessage ?? undefined) ? (delivery.lastErrorMessage as BounceDetail) : "refused"];
	}
	if (BY_CODE[code]) return BY_CODE[code];
	if (code.startsWith("attachment_")) return ATTACHMENT;
	if (delivery.status === "unknown") return BY_CODE.transport_ambiguous!;
	return retryable ? RESEND : PREPARE;
}
