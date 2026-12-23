// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0
//
// Build the push payload the service worker renders. Notification content is
// decision B (WISER-240 grill): title = sender, body = the mailbox it came to on
// the first line, where a lock screen never cuts it, then subject + a snippet of
// the message. Deliberately surfaces email content on the lock screen in
// exchange for at-a-glance triage. Tapping deep-links to the exact message.

import { htmlToSnippet as bodySnippet } from "../../../shared/html-text.ts";
import type { PushPayload } from "./types";

type BuildPushPayloadInput = {
	emailId: string;
	mailboxId: string;
	fromName?: string | null;
	fromAddress: string;
	subject?: string | null;
	/** Raw stored body (may be HTML or plain text). */
	body?: string | null;
	icon: string;
	badge: string;
};

const MAX_TITLE_LENGTH = 120;
const MAX_SUBJECT_LENGTH = 240;
const UNSAFE_NOTIFICATION_TEXT = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/gu;

/** A stored body (HTML or plain text) as one safe preview line for a list row or a lock screen. */
export function htmlToSnippet(raw: string | null | undefined, maxLength = 120): string {
	return truncateText(bodySnippet(raw, maxLength), maxLength);
}

function truncateText(value: string, maxLength: number): string {
	const safe = value.replace(UNSAFE_NOTIFICATION_TEXT, " ").replace(/\s+/g, " ").trim().normalize("NFC");
	const codePoints = Array.from(safe);
	if (codePoints.length <= maxLength) return safe;
	return `${codePoints.slice(0, maxLength - 1).join("").trimEnd()}…`;
}

export function buildPushPayload(input: BuildPushPayloadInput): PushPayload {
	const { emailId, mailboxId, fromName, fromAddress, subject, body, icon, badge } = input;

	const title = truncateText(
		fromName?.trim() || fromAddress.split("@")[0] || "New email",
		MAX_TITLE_LENGTH,
	) || truncateText(fromAddress.split("@")[0] || "New email", MAX_TITLE_LENGTH) || "New email";
	const subjectText = truncateText(subject?.trim() || "No subject", MAX_SUBJECT_LENGTH) || "No subject";
	const snippet = htmlToSnippet(body);

	return {
		title,
		body: `To ${mailboxId}\n${snippet ? `${subjectText} — ${snippet}` : subjectText}`,
		icon,
		badge,
		clickUrl: `/mailbox/${encodeURIComponent(mailboxId)}/open/${encodeURIComponent(emailId)}`,
		data: { emailId, mailboxId },
	};
}
