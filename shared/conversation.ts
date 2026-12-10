/** The two inbox tabs. Decided on ingest from headers and sender; a conversation with one human message is People. */
export const MAIL_CATEGORIES = ["people", "updates"] as const;
export type MailCategory = (typeof MAIL_CATEGORIES)[number];

export function isMailCategory(value: unknown): value is MailCategory {
	return MAIL_CATEGORIES.includes(value as MailCategory);
}

/** What the AI says a conversation needs. The AI slice writes it; null until it has. */
export const AI_LABELS = ["needs_reply", "waiting", "fyi"] as const;
export type AiLabel = (typeof AI_LABELS)[number];
export type SenderTrust = "verified_meta" | "verified_meta_policy" | "suspected_phishing" | "reported" | null;

export interface ListLabel {
	id: string;
	name: string;
	color: string;
}

/** One row of a threaded list: the conversation's latest message in the listed folder plus conversation-wide facts. */
export interface ConversationListRow {
	bulk_job_id?: string | null;
	id: string;
	conversation_id: string;
	subject: string | null;
	sender: string | null;
	sender_name: string | null;
	recipient: string | null;
	date: string | null;
	read: boolean;
	starred: boolean;
	thread_id: string | null;
	folder_id: string;
	snooze_source_folder_id?: string | null;
	snoozed_until?: string | null;
	in_reply_to: string | null;
	email_references: string | null;
	snippet: string;
	thread_count: number;
	thread_unread_count: number;
	participants: string;
	participant_names?: string;
	has_attachments: boolean;
	needs_reply?: boolean;
	has_draft?: boolean;
	category?: MailCategory;
	sender_trust?: SenderTrust;
	follow_up_name?: string | null;
	follow_up_company?: string | null;
	ai_label?: AiLabel | null;
	/** The person who last replied in this conversation, and when; the name is filled in by the API. */
	last_handled_by?: string | null;
	last_handled_at?: string | null;
	last_handled_name?: string | null;
	labels: ListLabel[];
}

/** A row of a list that spans mailboxes (All Inboxes, Waiting on them). */
export interface CrossMailboxRow extends ConversationListRow {
	mailboxId: string;
	latest_at: string;
}

/** A follow-up written ahead for one of the first rows of a Waiting on them list. */
export interface WaitingDraft {
	mailboxId: string;
	id: string;
	text: string;
	body: string;
}

/** A conversation put away until a time. `due` means its time came and there was nothing to bring back to the Inbox. */
export interface LaterItem {
	mailboxId: string;
	conversationId: string;
	latestEmailId: string;
	folderId: string;
	subject: string | null;
	sender: string | null;
	senderName: string | null;
	snippet: string;
	date: string | null;
	until: string;
	onlyIfNoReply: boolean;
	state: "waiting" | "due";
	setBy: string | null;
	setAt: string;
}

export type LaterMutationStatus =
	| "later"
	| "cleared"
	| "not_found"
	| "ineligible"
	| "too_large"
	| "outbound_delivery_active";
