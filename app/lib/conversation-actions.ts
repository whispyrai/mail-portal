import type { ConversationCommand, Place } from "../../shared/conversation-state.ts";

/**
 * The one action set. A row's menu, its hover buttons and swipes, the bulk bar, the open conversation's bar, the keys and
 * the command bar all offer these, worded the same, for the same conversations: what applies is decided by where the
 * conversation is, here and nowhere else.
 */
export type ActionId = "done" | "inbox" | "later" | "read" | "unread" | "trash";

export const ACTIONS: Record<ActionId, { label: string; done: string }> = {
	done: { label: "Done", done: "Done" },
	inbox: { label: "Move to Inbox", done: "Moved to Inbox" },
	later: { label: "Later", done: "Later" },
	read: { label: "Mark read", done: "Marked read" },
	unread: { label: "Mark unread", done: "Marked unread" },
	trash: { label: "Move to Trash", done: "Moved to Trash" },
};

/**
 * Where a conversation is, as its actions see it: its place, or for mail we wrote, Sent (ours, listed under Sent) and
 * Waiting (ours, in the Inbox waiting on them). A draft and a send on its way have no conversation actions.
 */
export type Where = Place | "sent" | "waiting" | "draft" | "outbox";

const BY_WHERE: Record<Where, readonly ActionId[]> = {
	inbox: ["done", "later", "read", "unread", "trash"],
	waiting: ["done", "later", "trash"],
	later: ["inbox", "done", "read", "unread", "trash"],
	done: ["inbox", "later", "read", "unread", "trash"],
	junk: ["inbox", "read", "unread", "trash"],
	trash: ["inbox", "read", "unread"],
	sent: ["later", "trash"],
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
export function whereOf(row: { place?: Place | null; folder_id?: string | null }, waiting = false): Where {
	if (row.folder_id === "draft" || row.folder_id === "outbox") return row.folder_id;
	if (waiting) return "waiting";
	const place = row.place ?? "inbox";
	if (place === "inbox" && row.folder_id === "sent") return "sent";
	return place;
}

/** The G1 command an action is. Later carries its time. */
export function commandOf(action: ActionId, until?: Date): ConversationCommand {
	if (action === "later") {
		if (!until) throw new Error("Later needs a time");
		return { kind: "later", until: until.toISOString() };
	}
	if (action === "read" || action === "unread") return { kind: "read", read: action === "read" };
	return { kind: "place", place: action };
}
