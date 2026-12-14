import type { List } from "./mail-path.ts";
import type { ActionId } from "./conversation-actions.ts";

/**
 * Every command the person can give, once. The keyboard resolves keys from this map, the shortcut guide is drawn from it
 * and the command bar offers its entries, so a key, its name and what it does cannot drift apart.
 *
 * What a command does is one of three things:
 * - `act`: a conversation command of the one apply() path (G1), on the open conversation or the ticked rows;
 * - `go`: a navigation to one of the views the URL can hold;
 * - `surface`: opening or moving between surfaces (the composer, a reply, the next row, this guide).
 */
export type Does =
	| { act: ActionId }
	| { go: List }
	| { surface: "move" | "write" | "help" };

export type Command = {
	id: string;
	label: string;
	/** The keys that run it, in order ("g", "i" is G then I), or none. */
	keys: readonly string[] | null;
	group: (typeof GROUPS)[number];
	does: Does;
};

export const GROUPS = ["Move Through Mail", "Act on Mail", "Write", "Go To"] as const;

const go = (list: List, key: string, label: string) => ({ id: `go-${list}`, label, keys: ["g", key], group: "Go To", does: { go: list } }) as const;

export const COMMANDS = [
	{ id: "next-message", label: "Next conversation", keys: ["j"], group: "Move Through Mail", does: { surface: "move" } },
	{ id: "previous-message", label: "Previous conversation", keys: ["k"], group: "Move Through Mail", does: { surface: "move" } },
	{ id: "open-message", label: "Open conversation", keys: ["Enter"], group: "Move Through Mail", does: { surface: "move" } },
	{ id: "close-surface", label: "Close", keys: ["Escape"], group: "Move Through Mail", does: { surface: "move" } },
	{ id: "focus-search", label: "Search or run a command", keys: ["/"], group: "Move Through Mail", does: { surface: "move" } },
	{ id: "done", label: "Done", keys: ["e"], group: "Act on Mail", does: { act: "done" } },
	{ id: "move-to-inbox", label: "Move to Inbox", keys: ["i"], group: "Act on Mail", does: { act: "inbox" } },
	{ id: "later", label: "Later…", keys: ["h"], group: "Act on Mail", does: { act: "later" } },
	{ id: "toggle-unread", label: "Mark read or unread", keys: ["u"], group: "Act on Mail", does: { act: "read" } },
	{ id: "trash", label: "Move to Trash", keys: ["#"], group: "Act on Mail", does: { act: "trash" } },
	{ id: "compose", label: "Compose", keys: ["c"], group: "Write", does: { surface: "write" } },
	{ id: "reply", label: "Reply", keys: ["r"], group: "Write", does: { surface: "write" } },
	{ id: "reply-all", label: "Reply all", keys: ["a"], group: "Write", does: { surface: "write" } },
	{ id: "forward", label: "Forward", keys: ["f"], group: "Write", does: { surface: "write" } },
	go("inbox", "i", "Go to Inbox"),
	go("later", "l", "Go to Later"),
	go("sent", "s", "Go to Sent"),
	go("drafts", "d", "Go to Drafts"),
	go("done", "e", "Go to Done"),
	go("junk", "j", "Go to Junk"),
	go("trash", "t", "Go to Trash"),
	{ id: "show-shortcuts", label: "Keyboard shortcuts", keys: ["?"], group: "Go To", does: { surface: "help" } },
] as const satisfies readonly Command[];

export type MailCommand = (typeof COMMANDS)[number]["id"];

export const commandById = (id: string): Command | undefined => COMMANDS.find((command) => command.id === id);

/** How a key reads in the guide and beside a command: "G then I", "E", "Esc". */
export function keyLabel(keys: readonly string[]) {
	const named: Record<string, string> = { Enter: "Enter", Escape: "Esc" };
	return keys.map((key) => named[key] ?? key.toUpperCase()).join(" then ");
}

/** The shortcut guide: every command that has keys, by group, in the map's order. */
export function shortcutGuide() {
	return GROUPS.map((group) => ({
		group,
		items: COMMANDS.filter((command) => command.group === group && command.keys).map((command) => ({ id: command.id, label: command.label, keys: keyLabel(command.keys!) })),
	})).filter((section) => section.items.length > 0);
}

/** The conversation action a command is (Done, Move to Inbox, Later, read or unread, Trash), if it is one. */
export function actionOfCommand(id: string): ActionId | undefined {
	const does = commandById(id)?.does;
	return does && "act" in does ? does.act : undefined;
}
