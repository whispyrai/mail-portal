import type { Owed, Place } from "./conversation-state.ts";
import type { OwnerBlank } from "./owner-blanks.ts";

/** Mail from a person, or from a machine. Decided on ingest from headers and sender; a conversation with one human message is People. */
export type MailCategory = "people" | "updates";

/** What the AI says a conversation needs. The AI slice writes it; null until it has. */
export const AI_LABELS = ["needs_reply", "waiting", "fyi"] as const;
export type AiLabel = (typeof AI_LABELS)[number];
export type SenderTrust = "verified" | "verified_meta" | "verified_meta_policy" | "suspected_phishing" | "reported" | "blocked" | "junk" | null;

/** One row of a threaded list: the conversation's latest message in the listed folder plus conversation-wide facts. */
export interface ConversationListRow {
	classification?: string | null;
	bulk_job_id?: string | null;
	id: string;
	conversation_id: string;
	subject: string | null;
	sender: string | null;
	sender_name: string | null;
	recipient: string | null;
	date: string | null;
	read: boolean;
	thread_id: string | null;
	/** The message's kind (inbox for received mail, sent, draft, outbox). Where the conversation is, is `place`. */
	folder_id: string;
	/** The conversation's state as the mailbox last decided it (shared/conversation-state.ts), and its sequence. */
	place?: Place | null;
	owed?: Owed | null;
	state_seq?: number | null;
	in_reply_to: string | null;
	email_references: string | null;
	snippet: string;
	thread_count: number;
	/** 1 while the conversation (or any copy of the message in another mailbox) is unread, else 0. */
	thread_unread_count: number;
	participants: string;
	participant_names?: string;
	has_attachments: boolean;
	has_draft?: boolean;
	category?: MailCategory;
	sender_trust?: SenderTrust;
	ai_label?: AiLabel | null;
	/** The person who last replied in this conversation, and when; the name is filled in by the API. */
	last_handled_by?: string | null;
	last_handled_at?: string | null;
	last_handled_name?: string | null;
	/** The Brief's one line, while it still describes the newest message. */
	brief_line?: string | null;
	/** An account notice from its verified sender that needs the person now, while it is in the Inbox. */
	urgent?: boolean;
}

/** A row of a list as the list engine reads it: its mailbox and its position in the list's order (shared/lists.ts). */
export interface CrossMailboxRow extends ConversationListRow {
	mailboxId: string;
	latest_at: string;
	/** One message that reached several of the list's mailboxes is one row: each conversation it is in, this one first. */
	copies?: MessageCopy[];
}

/** A conversation holding a copy of a message that reached several mailboxes, and whether it is read, as of which event. */
export type MessageCopy = { mailboxId: string; conversationId: string; read: boolean; stateSeq: number | null };
