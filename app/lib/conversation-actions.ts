import type { ConversationCommand, Place } from "../../shared/conversation-state.ts";

/**
 * The one action set. A row's menu, its hover buttons and swipes, the bulk bar, the open conversation's bar, the keys and
 * the command bar all offer these, worded the same, for the same conversations: what applies is decided by where the
 * conversation is, here and nowhere else.
 */
export type ActionId = "done" | "inbox" | "read" | "unread" | "trash";

export const ACTIONS: Record<ActionId, { label: string; done: string }> = {
	done: { label: "Done", done: "Done" },
	inbox: { label: "Move to Inbox", done: "Moved to Inbox" },
	read: { label: "Mark read", done: "Marked read" },
	unread: { label: "Mark unread", done: "Marked unread" },
	trash: { label: "Move to Trash", done: "Moved to Trash" },
};

/**
 * Where a conversation is, as its actions see it: its place, or Sent for mail we wrote. A draft and a send on its way
 * have no conversation actions.
 */
export type Where = Place | "sent" | "draft" | "outbox";

const BY_WHERE: Record<Where, readonly ActionId[]> = {
	inbox: ["done", "read", "unread", "trash"],
	done: ["inbox", "read", "unread", "trash"],
	junk: ["inbox", "read", "unread", "trash"],
	trash: ["inbox", "read", "unread"],
	sent: ["trash"],
	draft: [],
	outbox: [],
};

export const actionsFor = (where: Where): readonly ActionId[] => BY_WHERE[where];

/** Every action any of these conversations can take, in the set's order: a bulk bar over a mixed selection (a search). */
export const actionsForAll = (wheres: Iterable<Where>): ActionId[] => {
	const any = new Set([...wheres].flatMap((where) => [...actionsFor(where)]));
	return (Object.keys(ACTIONS) as ActionId[]).filter((id) => any.has(id));
};

/** Where a row's conversation is, from its place and the kind of message the row shows. */
export function whereOf(row: { place?: Place | null; folder_id?: string | null }): Where {
	if (row.folder_id === "draft" || row.folder_id === "outbox") return row.folder_id;
	const place = row.place ?? "inbox";
	if (place === "inbox" && row.folder_id === "sent") return "sent";
	return place;
}

/** The command an action is. */
export function commandOf(action: ActionId): ConversationCommand {
	if (action === "read" || action === "unread") return { kind: "read", read: action === "read" };
	return { kind: "place", place: action };
}
