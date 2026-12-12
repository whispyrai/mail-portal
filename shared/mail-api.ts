import { apiRequest, mailboxPath } from "./api-request.ts";
import type { CrossMailboxRow, InboxBundle, InboxSections, LaterItem, LaterMutationStatus } from "./conversation.ts";
import type { DeliveryFailure } from "./delivery-failure.ts";
import type { FeedRequest, MailboxFeed } from "./mailbox-change-feed.ts";

/** The one Inbox, Later, Waiting on them, delivery failures and the one change feed. */
export const mailApi = {
	inbox: (mailbox?: string | null) =>
		apiRequest<InboxSections>("GET", `/api/v1/inbox${mailbox ? `?${new URLSearchParams({ mailbox })}` : ""}`),
	inboxRows: (items: InboxBundle["items"]) =>
		apiRequest<{ items: CrossMailboxRow[] }>("POST", "/api/v1/inbox/rows", { items }),
	/** Allow or Block a new sender for good; `decision: null` undoes it, putting back what Block moved. */
	decideSender: (input: { address: string; decision: "allowed" | "blocked" | null; restore?: Record<string, string[]> }) =>
		apiRequest<{ moved: Record<string, string[]> }>("POST", "/api/v1/senders", input),

	/** Done with a conversation everywhere, or (`done: false`) back to the Inbox from Done or Junk. */
	setDone: (mailboxId: string, conversationId: string, done: boolean) =>
		apiRequest<{ done: boolean }>("POST", `${mailboxPath(mailboxId)}/done`, { conversationId, done }),

	later: (cursor: string | null) =>
		apiRequest<{ items: LaterItem[]; nextCursor: string | null }>("GET", `/api/v1/later${cursor ? `?${new URLSearchParams({ cursor })}` : ""}`),
	setLater: (mailboxId: string, input: { conversationId: string; emailId: string; folderId: string; until: string; onlyIfNoReply?: boolean }) =>
		apiRequest<{ status: LaterMutationStatus; affectedCount: number }>("POST", `/api/v1/mailboxes/${encodeURIComponent(mailboxId)}/later`, input),
	clearLater: (mailboxId: string, conversationId: string) =>
		apiRequest<{ status: LaterMutationStatus; affectedCount: number }>("POST", `${mailboxPath(mailboxId)}/later/clear`, { conversationId }),

	deliveryFailure: (mailboxId: string, emailId: string) =>
		apiRequest<{ failure: DeliveryFailure | null }>("GET", `${mailboxPath(mailboxId)}/emails/${encodeURIComponent(emailId)}/delivery-failure`),

	/** Poll this instead of every list: pass back each mailbox's nextCursor, and the open conversation as the heartbeat. */
	changes: (input: FeedRequest) => apiRequest<{ mailboxes: Record<string, MailboxFeed> }>("POST", "/api/v1/changes", input),
};
