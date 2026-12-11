import type { MailCommand } from "./mail-keyboard.ts";

/** Every keyboard shortcut, once: the guide lists them and the ⌘K palette offers each as an action. */
export const SHORTCUT_GROUPS: ReadonlyArray<{ label: string; items: ReadonlyArray<{ keys: string; label: string; command: MailCommand }> }> = [
	{
		label: "Move through mail",
		items: [
			{ keys: "J", label: "Next conversation", command: "next-message" },
			{ keys: "K", label: "Previous conversation", command: "previous-message" },
			{ keys: "Enter", label: "Open conversation", command: "open-message" },
			{ keys: "Esc", label: "Close the current surface", command: "close-surface" },
		],
	},
	{
		label: "Work with mail",
		items: [
			{ keys: "C", label: "Compose", command: "compose" },
			{ keys: "R", label: "Reply", command: "reply" },
			{ keys: "A", label: "Reply all", command: "reply-all" },
			{ keys: "F", label: "Forward", command: "forward" },
			{ keys: "E", label: "Done", command: "archive" },
			{ keys: "#", label: "Move to Trash", command: "trash" },
			{ keys: "U", label: "Mark read / unread", command: "toggle-unread" },
			{ keys: "H", label: "Later…", command: "later" },
			{ keys: "/", label: "Search mail", command: "focus-search" },
		],
	},
	{
		label: "Go to",
		items: [
			{ keys: "G then I", label: "Inbox", command: "go-inbox" },
			{ keys: "G then S", label: "Sent", command: "go-sent" },
			{ keys: "G then D", label: "Drafts", command: "go-drafts" },
			{ keys: "G then A", label: "Archive", command: "go-archive" },
			{ keys: "?", label: "Show the keyboard shortcuts", command: "show-shortcuts" },
		],
	},
];
