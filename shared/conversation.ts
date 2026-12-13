import type { Owed, Place } from "./conversation-state.ts";
import type { OwnerBlank } from "./owner-blanks.ts";

/** Mail from a person, or from a machine. Decided on ingest from headers and sender; a conversation with one human message is People. */
export type MailCategory = "people" | "updates";

/** What the AI says a conversation needs. The AI slice writes it; null until it has. */
export const AI_LABELS = ["needs_reply", "waiting", "fyi"] as const;
export type AiLabel = (typeof AI_LABELS)[number];
export type SenderTrust = "verified" | "verified_meta" | "verified_meta_policy" | "suspected_phishing" | "reported" | null;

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
	thread_id: string | null;
	/** The message's kind (inbox for received mail, sent, draft, outbox). Where the conversation is, is `place`. */
	folder_id: string;
	/** The conversation's state as the mailbox last decided it (shared/conversation-state.ts), and its sequence. */
	place?: Place | null;
	owed?: Owed | null;
	later_until?: string | null;
	state_seq?: number | null;
	in_reply_to: string | null;
	email_references: string | null;
	snippet: string;
	thread_count: number;
	thread_unread_count: number;
	participants: string;
	participant_names?: string;
	has_attachments: boolean;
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
	/** The Brief's one line, while it still describes the newest message. */
	brief_line?: string | null;
	/** An account notice from its verified sender that needs the person now (Needs You only). */
	urgent?: boolean;
}

/** A row of a list that spans mailboxes (All Inboxes, Waiting on them). */
export interface CrossMailboxRow extends ConversationListRow {
	mailboxId: string;
	latest_at: string;
}

/** One sender's line in Everything else: their conversations fold under it until opened. */
export interface InboxBundle {
	key: string;
	name: string;
	address: string;
	subject: string | null;
	latest_at: string;
	unread: number;
	/** Each conversation folded under the line, by its newest Inbox message, with its state when listed (it was in the Inbox). */
	items: { mailboxId: string; conversationId: string; emailId: string; owed: Owed; read: boolean; seq: number }[];
}

/** The one Inbox list: what you owe whom first, then who owes you, new senders, and one line per everyone else. */
export interface InboxSections {
	needsYou: CrossMailboxRow[];
	/** Waiting on them's first rows, how many it holds in all, and where its next rows start. */
	waiting: CrossMailboxRow[];
	waitingTotal: number;
	waitingNext: string | null;
	newSenders: CrossMailboxRow[];
	bundles: InboxBundle[];
}

/** A conversation put away in Later until a time; when the time comes it is back in the Inbox. */
export interface LaterItem {
	mailboxId: string;
	conversationId: string;
	latestEmailId: string;
	subject: string | null;
	sender: string | null;
	senderName: string | null;
	snippet: string;
	date: string | null;
	/** The kind of the message shown: received (inbox) or sent. */
	kind: string;
	until: string;
	/** The conversation's state when read (it is in Later until `until`), and its sequence. */
	owed: Owed;
	read: boolean;
	stateSeq: number;
	setBy: string | null;
	setAt: string | null;
}
