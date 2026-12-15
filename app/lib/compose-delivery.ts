import { ownerBlankMessage } from "../../shared/owner-blanks.ts";
import { htmlToParts, partsBlankCount, partsHaveWriting } from "../../shared/message-parts.ts";
import type { AttachmentRef } from "../types/index.ts";
import {
	evaluateComposeAttachments,
	type ComposeAttachmentRecord,
} from "./compose-attachment-policy.ts";
import {
	composeMissingAttachmentFingerprint,
	shouldWarnMissingAttachment,
} from "./compose-missing-attachment.ts";
import type { ComposeDraftSnapshot } from "./compose-draft-lifecycle.ts";
import { recipientProblem } from "./recipient-input.ts";
import { validateScheduledDate } from "./send-later.ts";

export interface ComposeDeliverySnapshot {
	to: string;
	cc: string;
	bcc: string;
	subject: string;
	body: string;
	attachments: ComposeAttachmentRecord[];
}

export type ComposeSendPlan =
	| { action: "error"; message: string }
	| { action: "confirm-missing-attachment"; fingerprint: string }
	| { action: "send"; attachmentRefs: AttachmentRef[] };

export function planComposeSend(input: {
	snapshot: ComposeDeliverySnapshot;
	scheduledFor?: string;
	confirmedMissingAttachmentFingerprint?: string;
}): ComposeSendPlan {
	const { snapshot, scheduledFor, confirmedMissingAttachmentFingerprint } = input;
	const recipientError = recipientProblem(snapshot);
	if (recipientError) return { action: "error", message: recipientError };
	const blanks = partsBlankCount(htmlToParts(snapshot.body));
	if (blanks) return { action: "error", message: ownerBlankMessage(blanks) };

	const attachmentPolicy = evaluateComposeAttachments(
		snapshot.attachments,
		snapshot.body,
	);
	if (!attachmentPolicy.ok) {
		return { action: "error", message: attachmentPolicy.error };
	}

	if (scheduledFor) {
		const schedule = validateScheduledDate(new Date(scheduledFor));
		if (!schedule.ok) return { action: "error", message: schedule.error };
	}

	const fingerprint = composeMissingAttachmentFingerprint({
		to: snapshot.to,
		cc: snapshot.cc,
		bcc: snapshot.bcc,
		subject: snapshot.subject,
		bodyHtml: snapshot.body,
		scheduledFor: scheduledFor ?? null,
		attachments: snapshot.attachments,
	});
	if (
		shouldWarnMissingAttachment({
			subject: snapshot.subject,
			bodyHtml: snapshot.body,
			attachments: snapshot.attachments,
		}) &&
		confirmedMissingAttachmentFingerprint !== fingerprint
	) {
		return { action: "confirm-missing-attachment", fingerprint };
	}

	return { action: "send", attachmentRefs: attachmentPolicy.refs };
}

export function composeDeliveryPersistenceKey(input: {
	mailboxId: string;
	draftId: string;
	draftVersion: number;
	scheduledFor?: string;
	mode: string;
	originalEmailId?: string;
}) {
	return [
		"mail-send",
		input.mailboxId,
		input.draftId,
		input.draftVersion,
		input.scheduledFor ?? "now",
		input.mode,
		input.originalEmailId ?? "none",
	].join(":");
}

/** A reply the writer added nothing to: nothing written in its greeting or body, and nothing attached. */
export function composeReplyIsUnwritten(snapshot: ComposeDraftSnapshot): boolean {
	return snapshot.attachments.length === 0 && !partsHaveWriting(htmlToParts(snapshot.body));
}

/** Nothing to keep: no recipient, subject, writing or file. The signature and a forward's history are not writing. */
export function composeDraftIsEmpty(snapshot: ComposeDraftSnapshot): boolean {
	return (
		!snapshot.to.trim() &&
		!snapshot.cc.trim() &&
		!snapshot.bcc.trim() &&
		!snapshot.subject.trim() &&
		!partsHaveWriting(htmlToParts(snapshot.body)) &&
		snapshot.attachments.length === 0
	);
}
