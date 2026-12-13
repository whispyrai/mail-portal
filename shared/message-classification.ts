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

export function messageTrust(row: { classification?: string | null; place?: string | null; folder_id?: string | null }): SenderTrust {
	if (row.folder_id === "sent" || row.folder_id === "draft" || row.folder_id === "outbox") return null;
	const classification = readMessageClassification(row.classification);
	if (classification?.authenticity === "lookalike") return "suspected_phishing";
	if (row.place === "junk" || row.folder_id === "spam") return "reported";
	return classification?.badge ?? null;
}
