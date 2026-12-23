import { useKumoToastManager } from "@cloudflare/kumo";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import {
	MAX_COMMAND_CONVERSATIONS,
	transition,
	type ConversationCommand,
	type ConversationEvent,
	type ConversationState,
} from "../../shared/conversation-state.ts";
import { mailApi, type CommandResult } from "../../shared/mail-api.ts";
import { failureReason } from "../components/ui/notice.ts";
import type { UnreadInbox } from "../../shared/mailbox-change-feed.ts";
import type { Email } from "~/types";

/**
 * Every conversation's state as this tab knows it: what it asked the mailbox for and has not heard back (`pending`),
 * and the newest state the mailbox told it, by a command's answer or the change feed (`known`, with the event's seq).
 * A row is drawn from the first of these that is newer than the row itself, and every list keeps a row by the same
 * rule on that state. Nothing else holds a conversation's place, owed or read.
 */
const known = new Map<string, { state: ConversationState; seq: number }>();
const pending = new Map<string, ConversationState>();
let version = 0;
const listeners = new Set<() => void>();
const changed = () => {
	version++;
	for (const listener of listeners) listener();
};
const subscribe = (listener: () => void) => {
	listeners.add(listener);
	return () => listeners.delete(listener);
};
const keyOf = (mailboxId: string, conversationId: string) => `${mailboxId}\n${conversationId}`;

/** The one id a row's conversation goes by: every link, search hit, notification and draft uses it. */
export const conversationIdOf = (row: Pick<Email, "id" | "conversation_id" | "thread_id">) => row.conversation_id ?? row.thread_id ?? row.id;

/** What drawing or acting on a row needs: its conversation, and the state it was listed with when it has one. */
export type Target = Pick<Email, "id"> & Partial<Pick<Email, "conversation_id" | "thread_id" | "place" | "owed" | "read" | "thread_unread_count" | "state_seq" | "copies">>;

/** A row and the other copies of its message: acting on a row that reached several mailboxes acts in each of them. */
const withCopies = ({ mailboxId, row }: { mailboxId: string; row: Target }) => [{ mailboxId, row }, ...(row.copies ?? [])
	.filter((copy) => copy.mailboxId !== mailboxId || copy.conversationId !== conversationIdOf(row))
	.map((copy) => ({ mailboxId: copy.mailboxId, row: { ...row, conversation_id: copy.conversationId, copies: undefined } }))];

const unreadOf = (row: Target) => (row.thread_unread_count !== undefined ? row.thread_unread_count : Number(!row.read));

/** The state a row says its conversation had when the list was read; none for a row that is no conversation yet (a draft). */
function rowState(row: Target): ConversationState | null {
	return row.place ? { place: row.place, owed: row.owed ?? "nobody", read: unreadOf(row) === 0 } : null;
}

function heldAt(mailboxId: string, conversationId: string, seq: number): ConversationState | null {
	const key = keyOf(mailboxId, conversationId);
	const told = known.get(key);
	return pending.get(key) ?? (told && told.seq > seq ? told.state : null);
}

const held = (mailboxId: string, row: Target) => heldAt(mailboxId, conversationIdOf(row), row.state_seq ?? 0);

/** Unread while any copy of the message is, each copy by its own state: the rule the merge on the server follows. */
const readNow = (mailboxId: string, row: Target) => row.copies
	? row.copies.every((copy) => heldAt(copy.mailboxId, copy.conversationId, copy.stateSeq ?? 0)?.read ?? copy.read)
	: held(mailboxId, row)?.read ?? unreadOf(row) === 0;

/** A row drawn with its conversation's state as this tab knows it now (the same object when nothing differs). */
export function withState<T extends Target>(mailboxId: string, row: T): T {
	const state = held(mailboxId, row);
	const read = readNow(mailboxId, row);
	const place = state?.place ?? row.place;
	const owed = state?.owed ?? row.owed;
	const unread = read ? 0 : Math.max(1, unreadOf(row));
	if (row.place === place && row.owed === owed && unreadOf(row) === unread) return row;
	return { ...row, place, owed, read, thread_unread_count: unread };
}

/** Rows drawn with this tab's conversation state; re-renders when that state changes. */
export function useConversationState(): typeof withState {
	useSyncExternalStore(subscribe, () => version, () => 0);
	return withState;
}

/** What each of the person's own and shared mailboxes last said is unread in its Inbox, and every message identity it named. */
const unreadSaid = new Map<string, UnreadInbox>();
const identities = new Map<string, string>();

/** The change feed's word on what is unread in a mailbox's Inbox. */
export function learnUnread(mailboxId: string, unread: UnreadInbox) {
	if ((unreadSaid.get(mailboxId)?.through ?? -1) >= unread.through) return;
	unreadSaid.set(mailboxId, unread);
	for (const [conversationId, identity] of Object.entries(unread.conversations)) identities.set(keyOf(mailboxId, conversationId), identity);
	changed();
}

/** The mailboxes left in the feed: one the person lost counts for nothing. */
export function keepUnread(mailboxIds: ReadonlySet<string>) {
	const gone = [...unreadSaid.keys()].filter((mailboxId) => !mailboxIds.has(mailboxId));
	for (const mailboxId of gone) unreadSaid.delete(mailboxId);
	if (gone.length) changed();
}

/** What every mailbox last said is unread, for a tab that opened after it was said. */
export const unreadHeard = () => [...unreadSaid];

type UnreadNow = { mailboxes: ReadonlyMap<string, ReadonlySet<string>>; all: number };
let counted: { version: number; unread: UnreadNow } | null = null;

/**
 * The unread conversations in each mailbox's Inbox now: what the mailbox said, moved by what this tab did or heard
 * since. `all` counts a message several mailboxes hold once, as the merged Inbox lists it.
 */
export function unreadNow(): UnreadNow {
	if (counted?.version === version) return counted.unread;
	const mailboxes = new Map([...unreadSaid].map(([mailboxId, said]) => [mailboxId, new Set(Object.keys(said.conversations))]));
	const move = (key: string, state: ConversationState) => {
		const [mailboxId, conversationId] = key.split("\n");
		if (state.place === "inbox" && !state.read) mailboxes.get(mailboxId)?.add(conversationId);
		else mailboxes.get(mailboxId)?.delete(conversationId);
	};
	for (const [key, { state, seq }] of known) if (seq > (unreadSaid.get(key.split("\n")[0])?.seq ?? Infinity)) move(key, state);
	for (const [key, state] of pending) move(key, state);
	const all = new Set([...mailboxes].flatMap(([mailboxId, unread]) => [...unread].map((id) => identities.get(keyOf(mailboxId, id)) ?? keyOf(mailboxId, id))));
	counted = { version, unread: { mailboxes, all: all.size } };
	return counted.unread;
}

/** The unread counts, kept current. */
export const useUnread = () => useSyncExternalStore(subscribe, unreadNow, unreadNow);

/** Every unread Inbox conversation of these mailboxes, loaded or not, as rows a command takes, and how far each mailbox had read its mail in. */
export function allUnread(mailboxIds: readonly string[]): Pick<Run, "rows" | "through"> {
	const { mailboxes } = unreadNow();
	return {
		rows: mailboxIds.flatMap((mailboxId) => [...mailboxes.get(mailboxId) ?? []].map((id) => ({ mailboxId, row: { id, conversation_id: id, place: "inbox" as const, read: false } }))),
		through: new Map(mailboxIds.flatMap((mailboxId) => { const said = unreadSaid.get(mailboxId); return said ? [[mailboxId, said.through]] : []; })),
	};
}

function learn(mailboxId: string, conversationId: string, state: ConversationState, seq: number): boolean {
	const key = keyOf(mailboxId, conversationId);
	const told = known.get(key);
	if (told && told.seq >= seq) return false;
	known.set(key, { state, seq });
	return true;
}

/** What a mailbox answers to a command: the conversations it changed. */
function learnAnswer(mailboxId: string, conversations: CommandResult["conversations"]) {
	for (const { conversationId, seq, state } of conversations) learn(mailboxId, conversationId, state, seq);
}

/** A pending state is cleared only if no newer command for the same conversation replaced it. */
function settle(states: ReadonlyMap<string, ConversationState>) {
	for (const [key, state] of states) if (pending.get(key) === state) pending.delete(key);
}

/** What the change feed says happened in a mailbox's conversations; true when any conversation's state changed. */
export function learnEvents(mailboxId: string, events: readonly ConversationEvent[]): boolean {
	let any = false;
	for (const event of events) if (event.conversationId && event.after) any = learn(mailboxId, event.conversationId, event.after, event.seq) || any;
	if (any) changed();
	return any;
}

/** Every list that reads conversation state, refreshed once a change lands so rows join the list they moved to. */
export function refreshLists(qc: QueryClient, mailboxIds: Iterable<string>) {
	for (const mailboxId of new Set(mailboxIds)) void qc.invalidateQueries({ queryKey: ["emails", mailboxId] });
	for (const root of ["lists", "unified-search"]) void qc.invalidateQueries({ queryKey: [root] });
}

const HANDLED_KEY = "mail-portal.handled";
const today = () => new Date().toDateString();

/** Conversations this person put away today (Done, Junk, Trash), for the Inbox Zero line. */
export function handledToday(): number {
	try {
		const stored = JSON.parse(localStorage.getItem(HANDLED_KEY) ?? "null") as { day: string; count: number } | null;
		return stored?.day === today() ? stored.count : 0;
	} catch {
		return 0;
	}
}

function countHandled(count: number) {
	try {
		localStorage.setItem(HANDLED_KEY, JSON.stringify({ day: today(), count: handledToday() + count }));
	} catch {
		// Private browsing keeps no count; the milestone still shows.
	}
}

export type Run = {
	command: ConversationCommand;
	/** The rows acted on, each with its own mailbox (a list across mailboxes sends one command per mailbox, one batch). */
	rows: Array<{ mailboxId: string; row: Target }>;
	/** Read only what had arrived by here in each mailbox (Mark All Read): mail that lands after the click stays unread. */
	through?: ReadonlyMap<string, number>;
	/** The toast line ("Done"); without one the change is quiet and has no Undo. */
	done?: string;
	/** A second line under it. */
	detail?: string;
	/** The toast line once Undo has put them back. */
	undone?: string;
	/** Batches this one's Undo also takes back: the read that opening the conversation did. */
	alsoUndo?: string[];
	/** When the rows come back, by Undo or because the command failed: the list picks them again. */
	onRestore?(): void;
};

const FAILED: Record<string, string> = {
	done: "Couldn’t mark the conversation Done",
	trash: "Couldn’t move the conversation to Trash",
	junk: "Couldn’t move the conversation to Junk",
	inbox: "Couldn’t move the conversation to the Inbox",
	read: "Couldn’t change read state",
};

/**
 * Do something to conversations. Each row shows its new state at once; one command per mailbox goes out under one
 * batch; the answer (or the feed) confirms it. A mailbox that fails gets its rows back and is named. A toast offers Undo, which is one more command: the mailbox puts back
 * every conversation of the batch that nobody changed since. Returns the batch.
 */
export function useRun() {
	const qc = useQueryClient();
	const toasts = useKumoToastManager();
	return (run: Run): string => {
		const batch = crypto.randomUUID();
		const byMailbox = new Map<string, string[]>();
		const before = new Map<string, ConversationState>();
		const mine = new Map<string, ConversationState>();
		for (const each of run.rows) {
			// The copies of one message count once, whichever of them the mailboxes have named.
			const keys = withCopies(each).map(({ mailboxId, row }) => keyOf(mailboxId, conversationIdOf(row)));
			const identity = keys.map((key) => identities.get(key)).find(Boolean) ?? keys[0];
			for (const key of keys) if (!identities.has(key)) identities.set(key, identity);
		}
		for (const { mailboxId, row } of run.rows.flatMap(withCopies)) {
			const conversationId = conversationIdOf(row);
			const key = keyOf(mailboxId, conversationId);
			const current = held(mailboxId, row) ?? rowState(row);
			const after = !current ? null : run.command.kind === "read" ? (current.read === run.command.read ? null : { ...current, read: run.command.read }) : transition(current, run.command);
			if (current && !after) continue;
			byMailbox.set(mailboxId, [...new Set([...(byMailbox.get(mailboxId) ?? []), conversationId])]);
			if (current && after) {
				before.set(key, current);
				mine.set(key, after);
				pending.set(key, after);
			}
		}
		if (!byMailbox.size) return batch;
		changed();
		const failed = new Map<string, unknown>();
		const landed = new Set<string>();
		const refused = (command: string) => {
			const [error] = failed.values();
			const where = byMailbox.size > 1 ? `${[...failed.keys()].join(", ")}: ` : "";
			toasts.add({ title: command, description: `${where}${failureReason(error)}`, variant: "error" });
		};
		const sent = Promise.all([...byMailbox].flatMap(([mailboxId, all]) => {
			const through = run.through?.get(mailboxId);
			const command = run.command.kind === "read" && through !== undefined ? { ...run.command, through } : run.command;
			return Array.from({ length: Math.ceil(all.length / MAX_COMMAND_CONVERSATIONS) }, (_, index) =>
				mailApi.command(mailboxId, { command, conversationIds: all.slice(index * MAX_COMMAND_CONVERSATIONS, (index + 1) * MAX_COMMAND_CONVERSATIONS), batch }).then(
					(result) => { learnAnswer(mailboxId, result.conversations); landed.add(mailboxId); },
					(error: unknown) => void failed.set(mailboxId, error),
				));
		})).then(() => {
			settle(mine);
			changed();
			if (failed.size) {
				run.onRestore?.();
				refused(FAILED[run.command.kind === "place" ? run.command.place : run.command.kind]);
			} else if (run.command.kind === "place" && run.command.place !== "inbox") countHandled(mine.size);
			refreshLists(qc, byMailbox.keys());
		});
		if (!run.done) return batch;
		const undo = () => {
			const back = new Map(before);
			for (const [key, state] of back) pending.set(key, state);
			changed();
			run.onRestore?.();
			// Undo goes out once the command it takes back has landed, so the mailbox always has the batch to undo.
			void sent.then(() => {
				failed.clear();
				return Promise.all([...landed].flatMap((mailboxId) => [batch, ...(run.alsoUndo ?? [])].map((each) =>
					mailApi.command(mailboxId, { command: { kind: "undo", batch: each }, conversationIds: [] }).then(
						(result) => learnAnswer(mailboxId, result.conversations),
						(error: unknown) => void failed.set(mailboxId, error),
					))));
			}).then(() => {
				settle(back);
				changed();
				refreshLists(qc, byMailbox.keys());
				if (failed.size) refused("Couldn’t undo");
				else if (run.undone && landed.size) toasts.add({ title: run.undone });
			});
		};
		// The toast mounts after the first paint, so the rows have already moved when it appears.
		requestAnimationFrame(() => setTimeout(() => {
			const id = toasts.add({
				title: run.done,
				description: run.detail,
				actions: [{ children: "Undo", variant: "secondary" as const, size: "sm" as const, onClick: () => { toasts.close(id); undo(); } }],
			});
		}));
		return batch;
	};
}

/**
 * Block a sender in all the person's own and shared mailboxes: their mail there goes to Junk, now and from now on, until
 * Undo. The conversation it was asked on (`row`) shows it at once, the others once the mailboxes answer.
 */
export function useBlockSender() {
	const qc = useQueryClient();
	const toasts = useKumoToastManager();
	return async ({ address, name, mailboxId, row }: { address: string; name: string; mailboxId: string; row: Target }) => {
		const batch = crypto.randomUUID();
		const before = new Map(withCopies({ mailboxId, row }).flatMap((copy) => {
			const state = held(copy.mailboxId, copy.row) ?? rowState(copy.row);
			return state?.place === "inbox" ? [[keyOf(copy.mailboxId, conversationIdOf(copy.row)), state]] : [];
		}));
		const decide = async (decision: "blocked" | null, states: ReadonlyMap<string, ConversationState>) => {
			for (const [key, state] of states) pending.set(key, state);
			changed();
			try {
				const { mailboxes } = await mailApi.decideSender({ address, decision, batch });
				for (const [id, conversations] of Object.entries(mailboxes)) learnAnswer(id, conversations);
				refreshLists(qc, Object.keys(mailboxes));
			} finally {
				settle(states);
				changed();
			}
		};
		const undo = () => decide(null, before).catch((error: unknown) =>
			void toasts.add({ title: "Couldn’t undo", description: failureReason(error), variant: "error" }));
		try {
			await decide("blocked", new Map([...before].map(([key, state]) => [key, { ...state, place: "junk" as const }])));
		} catch (error) {
			toasts.add({ title: `Couldn’t block ${name}`, description: failureReason(error), variant: "error" });
			return;
		}
		const id = toasts.add({
			title: `${name} is blocked`,
			description: "Their mail goes to Junk in all your mailboxes, shared ones included.",
			actions: [{ children: "Undo", variant: "secondary" as const, size: "sm" as const, onClick: () => { toasts.close(id); void undo(); } }],
		});
	};
}
