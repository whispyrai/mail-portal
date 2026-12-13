import { apiRequest, mailboxPath } from "./api-request.ts";
import type { CrossMailboxRow } from "./conversation.ts";
import type { InboxPages, ListName, ListPage, SearchPage } from "./lists.ts";
import type { ConversationCommand, ConversationState } from "./conversation-state.ts";
import type { FeedRequest, MailboxFeed } from "./mailbox-change-feed.ts";
import type { Operation } from "./operation.ts";

/** What a mailbox answers to a command: the batch it went under and each conversation it changed, with the event's seq. */
export type CommandResult = { batch: string; conversations: Array<{ conversationId: string; seq: number; state: ConversationState }> };

const query = (params: Record<string, string | number | null | undefined>) => {
	const search = new URLSearchParams(Object.entries(params).flatMap(([key, value]) => (value === null || value === undefined || value === "" ? [] : [[key, String(value)]])));
	return search.size ? `?${search}` : "";
};

/** Every list (through the one list engine), conversation commands, delivery failures and the one change feed. */
export const mailApi = {
	/** The first page of each Inbox section, in one answer; `mailbox` narrows it to one mailbox. */
	inbox: (mailbox: string | null, signal?: AbortSignal) =>
		apiRequest<InboxPages<CrossMailboxRow>>("GET", `/api/v1/inbox${query({ mailbox })}`, undefined, signal),
	/** A page of any list after `cursor`; `group` narrows Everything Else to one sender's line. */
	list: (list: ListName, params: { mailbox?: string | null; cursor?: string | null; group?: string | null; limit?: number }, signal?: AbortSignal) =>
		apiRequest<ListPage<CrossMailboxRow>>("GET", `/api/v1/lists/${list}${query(params)}`, undefined, signal),
	/** Everything Else's sender lines after `cursor`. */
	senders: (params: { mailbox?: string | null; cursor?: string | null }, signal?: AbortSignal) =>
		apiRequest<InboxPages<CrossMailboxRow>["senders"]>("GET", `/api/v1/lists/everything-else/senders${query(params)}`, undefined, signal),
	/** A merged page of a search over the person's mailboxes (or `mailbox`): conversations, or with `files` their files. */
	search: <Hit>(input: { query: string; timezone: string; files?: boolean; cursor?: string | null }, mailbox: string | null, signal?: AbortSignal) =>
		apiRequest<SearchPage<Hit>>("POST", `/api/v1/search${query({ mailbox })}`, input, signal),
	/** Allow or Block a new sender for good, under the client's batch; `decision: null` with the same batch is its Undo. */
	decideSender: (input: { address: string; decision: "allowed" | "blocked" | null; batch: string }) =>
		apiRequest<{ batch: string }>("POST", "/api/v1/senders", input),

	/** One command over some of a mailbox's conversations (Done, Later, Inbox, Junk, Trash, read), or the Undo of a batch. */
	command: (mailboxId: string, input: { command: ConversationCommand | { kind: "undo"; batch: string }; conversationIds: string[]; batch?: string }) =>
		apiRequest<CommandResult>("POST", `${mailboxPath(mailboxId)}/commands`, input),


	/** Every live operation in the person's mailboxes; the feed carries what moves after. */
	operations: () => apiRequest<{ mailboxes: Record<string, Operation[]> }>("GET", "/api/v1/operations"),
	/** Undo a waiting send, or stop a draft or Brief being written. */
	cancelOperation: (mailboxId: string, operationId: string) =>
		apiRequest<{ recoveredDraftId?: string; operation?: Operation }>("POST", `${mailboxPath(mailboxId)}/operations/${encodeURIComponent(operationId)}/cancel`, {}),
	/** Send a failure again (an unclear send only once the person accepts it may arrive twice), or a campaign's failed copies. */
	retryOperation: (mailboxId: string, operationId: string, acknowledgeDuplicateRisk = false) =>
		apiRequest<{ operation?: Operation }>("POST", `${mailboxPath(mailboxId)}/operations/${encodeURIComponent(operationId)}/retry`, { acknowledgeDuplicateRisk }),

	/** Poll this instead of every list: pass back each mailbox's nextCursor, and the open conversation as the heartbeat. */
	changes: (input: FeedRequest) => apiRequest<{ mailboxes: Record<string, MailboxFeed> }>("POST", "/api/v1/changes", input),
};
