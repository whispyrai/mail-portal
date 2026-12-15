import { COMMANDS, keyLabel, type MailCommand } from "./commands.ts";
import { LIST_NAMES, LISTS, listPath, pathOf, type List } from "./mail-path.ts";
import { actionsFor, type ActionId, type Where } from "./conversation-actions.ts";

/** What choosing an entry does: give a command of the map, go to a view's URL, or set the target aside until a time. */
export type BarRun = { command: MailCommand } | { navigate: string } | { later: Date };

/** `keys` is the entry's shortcut, shown only where there is a keyboard; `detail` always shows. */
export type BarEntry = { id: string; label: string; detail?: string; keys?: string; run: BarRun };

export type BarContext = {
	/** A conversation is open, or rows are ticked: the conversation actions have something to act on. */
	target: boolean;
	/** A conversation is open: Reply, Reply all and Forward answer it. */
	conversationOpen: boolean;
	admin: boolean;
	/** The list on screen and the mailbox it is narrowed to. */
	list: List | null;
	scope: string | null;
	mailboxes: readonly { id: string; email: string }[];
	laterPresets: readonly { label: string; at: Date; when: string }[];
};

const SETTINGS = [["you", "You"], ["notifications", "Notifications"], ["rules", "Rules"]] as const;
const TEAM = [["people", "People"], ["company-notes", "Company Notes"], ["health", "Health"]] as const;

/**
 * Everything the command bar offers, in the order it offers it: actions on the open conversation or the ticked rows
 * (Done, Move to Inbox, Later at a time, read, Trash), writing (Compose, Reply), every list, every mailbox, Settings and
 * Team. A command keeps the key the guide lists for it.
 */
export function commandBarEntries(context: BarContext): BarEntry[] {
	// The actions of the list on screen (the one action set); a search spans every place, so each row decides for itself.
	const where: Where | null = context.list === "drafts" ? "draft" : context.list;
	const applies = (action: ActionId) => !where || actionsFor(where).includes(action) || (action === "read" && actionsFor(where).includes("unread"));
	const fromMap = (keep: (command: (typeof COMMANDS)[number]) => boolean) => COMMANDS.filter(keep).map((command): BarEntry => ({
		id: command.id, label: command.label, keys: command.keys ? keyLabel(command.keys) : undefined, run: { command: command.id },
	}));
	return [
		...context.target ? [
			...fromMap((command) => "act" in command.does && applies(command.does.act)),
			...!applies("later") ? [] : context.laterPresets.map((preset): BarEntry => ({ id: `later-${preset.label}`, label: `Later: ${preset.label}`, detail: preset.when, run: { later: preset.at } })),
		] : [],
		// Compose always; Reply, Reply all and Forward when there is a conversation to answer.
		...fromMap((command) => "surface" in command.does && command.does.surface === "write" && (command.id === "compose" || context.conversationOpen)),
		// A list keeps the mailbox the screen is narrowed to.
		...LISTS.map((list): BarEntry => {
			const command = COMMANDS.find((each) => "go" in each.does && each.does.go === list)!;
			return { id: command.id, label: command.label, keys: keyLabel(command.keys!), run: { navigate: listPath(list, context.scope) } };
		}),
		// A mailbox narrows the list on screen (the Inbox off a list); every mailbox together is one more entry.
		...context.mailboxes.length > 1 ? [
			...context.scope ? [{ id: "mailbox-all", label: "Show all your mailboxes", run: { navigate: listPath(context.list ?? "inbox") } }] : [],
			...context.mailboxes.filter((box) => box.id !== context.scope).map((box): BarEntry => ({
				id: `mailbox-${box.id}`, label: `Show ${box.email}`, detail: LIST_NAMES[context.list ?? "inbox"], run: { navigate: listPath(context.list ?? "inbox", box.id) },
			})),
		] : [],
		...SETTINGS.map(([tab, name]): BarEntry => ({ id: `settings-${tab}`, label: `Settings: ${name}`, run: { navigate: pathOf({ view: "settings", tab, mailbox: context.scope }) } })),
		...context.admin ? TEAM.map(([tab, name]): BarEntry => ({ id: `team-${tab}`, label: `Team: ${name}`, run: { navigate: pathOf({ view: "team", tab }) } })) : [],
		...fromMap((command) => command.id === "show-shortcuts"),
	];
}

const words = (text: string) => text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** An entry matches when every word typed starts a word of its name or its detail: "later sun", "hello", "trash". */
export function matchesEntry(entry: BarEntry, typed: string) {
	const want = words(typed);
	const own = words(`${entry.label} ${entry.detail ?? ""}`);
	return want.length > 0 && want.every((word) => own.some((each) => each.startsWith(word)));
}
