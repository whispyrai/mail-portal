import type { AiLabel, SenderTrust } from "./conversation.ts";

export type MessageKind = "person" | "notification" | "newsletter" | "receipt" | "bounce" | "auto-reply";
export type MessageClassification = {
	kind: MessageKind;
	authenticity: "authenticated" | "unverified" | "lookalike";
	notice: "urgent" | "action" | "account" | null;
	critical: boolean;
	outreach: boolean;
	feedback: boolean;
	permanentBounce: boolean;
	badge: "verified" | "verified_meta" | "verified_meta_policy" | null;
	company: string | null;
	role: string | null;
	label: AiLabel | null;
	needsModelLabel: boolean;
};

export function readMessageClassification(value: string | null | undefined): MessageClassification | null {
	return value == null ? null : JSON.parse(value) as MessageClassification;
}

export function messageTrust(row: { classification?: string | null; place?: string | null; junk_reason?: "reported" | "blocked" | "junk" | null; folder_id?: string | null }): SenderTrust {
	if (row.folder_id === "sent" || row.folder_id === "draft" || row.folder_id === "outbox") return null;
	const classification = readMessageClassification(row.classification);
	if (classification?.authenticity === "lookalike") return "suspected_phishing";
	if (row.place === "junk") return row.junk_reason ?? "junk";
	return classification?.badge ?? null;
}

/**
 * What an open message says of its sender while its conversation is in `place`, the newest this tab knows, whenever the
 * message was read; `unsafe` when it is suspected phishing or in Junk.
 */
export function messageTrustOf(message: Parameters<typeof messageTrust>[0] & { sender_trust?: SenderTrust } | undefined, place: string | null | undefined) {
	const said = message?.sender_trust;
	const trust = message ? messageTrust({ ...message, place, junk_reason: said === "reported" || said === "blocked" ? said : null }) : null;
	return { trust, unsafe: trust === "suspected_phishing" || trust === "reported" || trust === "blocked" || trust === "junk" };
}
