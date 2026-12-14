import type { AiLabel, ConversationListRow, MailCategory, MessageCopy } from "../../shared/conversation.ts";
import type { Owed, Place } from "../../shared/conversation-state.ts";
// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

export interface SignatureSettings {
	enabled: boolean;
	text: string;
	html?: string;
}

export interface MailboxSettings {
	fromName?: string;
	signature?: SignatureSettings;
}

export interface Mailbox {
	id: string;
	email: string;
	name: string;
	type?: "PERSONAL" | "SHARED";
	/** The person's own mailbox or a shared one they belong to; false for one only an admin opens. */
	mine?: boolean;
	settings?: MailboxSettings;
}

export interface Email {
	classification?: string | null;
	bulk_job_id?: string | null;
	sender_trust?: ConversationListRow["sender_trust"];
	urgent?: boolean;
	/** The conversations a message that reached several mailboxes is in (the list shows it once; an action takes them all). */
	copies?: MessageCopy[];
	id: string;
	/** Stable grouping key returned by threaded folder lists. */
	conversation_id?: string | null;
	thread_id?: string | null;
	/** The message's kind: inbox (received), sent, draft or still sending (outbox). Where its conversation is, is `place`. */
	folder_id?: string | null;
	/** The conversation's state with the sequence it was read at (list rows and the open conversation). */
	place?: Place | null;
	owed?: Owed | null;
	later_until?: string | null;
	state_seq?: number | null;
	subject: string;
	sender: string;
	sender_name?: string | null;
	recipient: string;
	cc?: string;
	bcc?: string;
	date: string;
	read: boolean;
	body?: string | null;
	body_external?: boolean;
	in_reply_to?: string | null;
	email_references?: string | null;
	message_id?: string | null;
	raw_headers?: string | null;
	draft_version?: number;
	attachments?: Attachment[];
	snippet?: string | null;
	has_attachments?: boolean;
	// Thread aggregate fields (only present in threaded list view)
	thread_count?: number;
	thread_unread_count?: number;
	participants?: string;
	participant_names?: string;
	has_draft?: boolean;
	/** People or Updates, decided on ingest. */
	category?: MailCategory;
	/** What the AI says the conversation needs; absent until it has looked. */
	ai_label?: AiLabel | null;
	/** The Brief's one line, while it still describes the newest message. */
	brief_line?: string | null;
	/** Who last replied in the conversation and when (shared mailboxes). */
	last_handled_by?: string | null;
	last_handled_name?: string | null;
	last_handled_at?: string | null;
	/** In a conversation: the teammate who wrote this message of ours, and whether that is the signed-in person. */
	sent_by_name?: string | null;
	sent_by_you?: boolean;
}

export interface Attachment {
	id: string;
	filename: string;
	mimetype: string;
	size: number;
	content_id?: string;
	disposition?: string;
}

export type {
	AttachmentKind,
	MailboxAttachmentItem,
	MailboxAttachmentPage,
} from "../../shared/mailbox-attachments.ts";

/**
 * A reference to a file to attach, sent to the server instead of the bytes
 * (upload-first model): a freshly uploaded staging file, or a file already
 * stored against another email (e.g. a draft being sent).
 */
export type AttachmentRef =
	| {
			kind: "upload";
			uploadId: string;
			disposition?: "attachment" | "inline";
			contentId?: string;
	  }
	| {
			kind: "existing";
			emailId: string;
			attachmentId: string;
			disposition?: "attachment" | "inline";
	  };

export interface Folder {
	hasMail?: boolean;
	id: string;
	name: string;
	unreadCount: number;
}

export type { OutboundDeliveryStatus } from "../../shared/delivery-status.ts";
import type { OutboundDeliveryStatus } from "../../shared/delivery-status.ts";
import type { Operation } from "../../shared/operation.ts";

export interface OutboundEnqueueResponse {
	deliveryId: string;
	id: string;
	status: OutboundDeliveryStatus;
	undoUntil: string;
	scheduledFor: string | null;
	replayed: boolean;
	outcome: "enqueued" | "active_replay" | "terminal_replay";
	/** The send's operation row: its toast and row show from this at once. */
	operation: Operation | null;
}
