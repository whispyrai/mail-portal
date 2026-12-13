import { apiRequest, mailboxPath } from "./api-request.ts";
import type { CrossMailboxRow, InboxBundle, InboxSections, LaterItem } from "./conversation.ts";
import type { ConversationCommand, ConversationState } from "./conversation-state.ts";
import type { DeliveryFailure } from "./delivery-failure.ts";
import type { FeedRequest, MailboxFeed } from "./mailbox-change-feed.ts";

/** What a mailbox answers to a command: the batch it went under and each conversation it changed, with the event's seq. */
export type CommandResult = { batch: string; conversations: Array<{ conversationId: string; seq: number; state: ConversationState }> };

/** The one Inbox, Later, Waiting on them, conversation commands, delivery failures and the one change feed. */
export const mailApi = {
	inbox: (mailbox?: string | null) =>
		apiRequest<InboxSections>("GET", `/api/v1/inbox${mailbox ? `?${new URLSearchParams({ mailbox })}` : ""}`),
	inboxRows: (items: InboxBundle["items"]) =>
		apiRequest<{ items: CrossMailboxRow[] }>("POST", "/api/v1/inbox/rows", { items }),
	/** Allow or Block a new sender for good, under the client's batch; `decision: null` with the same batch is its Undo. */
	decideSender: (input: { address: string; decision: "allowed" | "blocked" | null; batch: string }) =>
		apiRequest<{ batch: string }>("POST", "/api/v1/senders", input),

	/** One command over some of a mailbox's conversations (Done, Later, Inbox, Junk, Trash, read), or the Undo of a batch. */
	command: (mailboxId: string, input: { command: ConversationCommand | { kind: "undo"; batch: string }; conversationIds: string[]; batch?: string }) =>
		apiRequest<CommandResult>("POST", `${mailboxPath(mailboxId)}/commands`, input),

	later: (cursor: string | null) =>
		apiRequest<{ items: LaterItem[]; nextCursor: string | null }>("GET", `/api/v1/later${cursor ? `?${new URLSearchParams({ cursor })}` : ""}`),

	deliveryFailure: (mailboxId: string, emailId: string) =>
		apiRequest<{ failure: DeliveryFailure | null }>("GET", `${mailboxPath(mailboxId)}/emails/${encodeURIComponent(emailId)}/delivery-failure`),

	/** Poll this instead of every list: pass back each mailbox's nextCursor, and the open conversation as the heartbeat. */
	changes: (input: FeedRequest) => apiRequest<{ mailboxes: Record<string, MailboxFeed> }>("POST", "/api/v1/changes", input),
};
