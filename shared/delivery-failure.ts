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
