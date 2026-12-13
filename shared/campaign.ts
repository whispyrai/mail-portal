import type { OutboundDeliveryStatus } from "./delivery-status.ts";

/** One page of who a message to many people went to and what happened to each copy; the totals are its operation's. */
export interface CampaignRecipientPage {
	recipients: { emailId: string; email: string; status: "replied" | OutboundDeliveryStatus }[];
	/** Copies whose conversation has mail back from that person since. */
	replied: number;
}
