import { apiRequest, mailboxPath } from "./api-request.ts";
import type { CrossMailboxRow, LaterItem, LaterMutationStatus, MailCategory } from "./conversation.ts";
import type { DeliveryFailure } from "./delivery-failure.ts";
import type { FeedRequest, MailboxFeed } from "./mailbox-change-feed.ts";

type CategoryCounts = Record<MailCategory, { conversations: number; unread: number }>;

/** The cross-mailbox lists, Later, Follow Up, delivery failures and the one change feed. */
export const mailApi = {
	allInboxes: (input: { category?: MailCategory; cursor?: string | null; limit?: number } = {}) =>
		apiRequest<{ items: CrossMailboxRow[]; counts: CategoryCounts; nextCursor: string | null }>(
			"GET",
			`/api/v1/inbox?${new URLSearchParams({
				...(input.category ? { category: input.category } : {}),
				...(input.cursor ? { cursor: input.cursor } : {}),
				...(input.limit ? { limit: String(input.limit) } : {}),
			})}`,
		),

	followUp: (cursor: string | null) =>
		apiRequest<{ items: CrossMailboxRow[]; nextCursor: string | null }>("GET", `/api/v1/follow-up${cursor ? `?${new URLSearchParams({ cursor })}` : ""}`),
	dismissFollowUp: (mailboxId: string, conversationId: string) =>
		apiRequest<{ dismissed: true }>("POST", `${mailboxPath(mailboxId)}/follow-up/dismiss`, { conversationId }),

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
