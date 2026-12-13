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
import { Folders, placeOfList } from "../../shared/folders.ts";
import { mailApi, type CommandResult } from "../../shared/mail-api.ts";
import { failureReason } from "~/components/ui/notice";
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
export type Target = Pick<Email, "id"> & Partial<Pick<Email, "conversation_id" | "thread_id" | "place" | "owed" | "read" | "thread_unread_count" | "later_until" | "state_seq">>;

const unreadOf = (row: Target) => (row.thread_unread_count !== undefined ? row.thread_unread_count : Number(!row.read));

/** The state a row says its conversation had when the list was read; none for a row that is no conversation yet (a draft). */
function rowState(row: Target): ConversationState | null {
	return row.place ? { place: row.place, owed: row.owed ?? "nobody", read: unreadOf(row) === 0, laterUntil: row.later_until ?? null } : null;
}

function held(mailboxId: string, row: Target): ConversationState | null {
	const key = keyOf(mailboxId, conversationIdOf(row));
	const told = known.get(key);
	return pending.get(key) ?? (told && told.seq > (row.state_seq ?? 0) ? told.state : null);
}

/** A row drawn with its conversation's state as this tab knows it now (the same object when nothing differs). */
export function withState<T extends Target>(mailboxId: string, row: T): T {
	const state = held(mailboxId, row);
	if (!state) return row;
	const unread = state.read ? 0 : Math.max(1, unreadOf(row));
	if (row.place === state.place && row.owed === state.owed && (row.later_until ?? null) === state.laterUntil && unreadOf(row) === unread) return row;
	return { ...row, place: state.place, owed: state.owed, later_until: state.laterUntil, read: state.read, thread_unread_count: unread };
}

/** Whether a row belongs to a list, read from its conversation's state: the one rule every list and its count follow. */
export function inList(list: string, row: Target): boolean {
	const place = placeOfList(list);
	if (place) return !row.place || row.place === place;
	if (list === Folders.SENT) return row.place !== "junk" && row.place !== "trash";
	return true;
}

/** Rows drawn with this tab's conversation state; re-renders when that state changes. */
export function useConversationState(): typeof withState {
	useSyncExternalStore(subscribe, () => version, () => 0);
	return withState;
}

/** The version of this tab's conversation state, for a memoized reader of it (a list's `select`). */
export const useConversationStateVersion = () => useSyncExternalStore(subscribe, () => version, () => 0);

function learn(mailboxId: string, conversationId: string, state: ConversationState, seq: number): boolean {
	const key = keyOf(mailboxId, conversationId);
	const told = known.get(key);
	if (told && told.seq >= seq) return false;
	known.set(key, { state, seq });
	return true;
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
	for (const root of ["all-inboxes", "waiting", "later", "junk", "unified-search"]) void qc.invalidateQueries({ queryKey: [root] });
}

const HANDLED_KEY = "mail-portal.handled";
const today = () => new Date().toDateString();

/** Conversations this person put away today (Done, Later, Junk, Trash), for the Inbox Zero line. */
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
	/** The toast line ("Done", "Later: Sun, Dec 13, 9:00 AM"); without one the change is quiet and has no Undo. */
	done?: string;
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
	later: "Couldn’t set Later",
	read: "Couldn’t change read state",
};

/**
 * Do something to conversations. Each row shows its new state at once; one command per mailbox goes out under one
 * batch; the answer (or the feed) confirms it. A toast offers Undo, which is one more command: the mailbox puts back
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
		for (const { mailboxId, row } of run.rows) {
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
		// A pending state is cleared only if no newer command for the same conversation replaced it.
		const settle = (states: Map<string, ConversationState>) => {
			for (const [key, state] of states) if (pending.get(key) === state) pending.delete(key);
		};
		const accept = (mailboxId: string, result: CommandResult) => {
			for (const { conversationId, seq, state } of result.conversations) learn(mailboxId, conversationId, state, seq);
		};
		const send = (command: Run["command"] | { kind: "undo"; batch: string }, ids: (mailboxId: string) => string[], under?: string) =>
			Promise.all([...byMailbox.keys()].flatMap((mailboxId) => {
				const all = ids(mailboxId);
				const parts = all.length ? Array.from({ length: Math.ceil(all.length / MAX_COMMAND_CONVERSATIONS) }, (_, index) => all.slice(index * MAX_COMMAND_CONVERSATIONS, (index + 1) * MAX_COMMAND_CONVERSATIONS)) : [[]];
				return parts.map((conversationIds) => mailApi.command(mailboxId, { command, conversationIds, ...(under ? { batch: under } : {}) }).then((result) => accept(mailboxId, result)));
			}));
		const sent = send(run.command, (mailboxId) => byMailbox.get(mailboxId) ?? [], batch).then(
			() => {
				settle(mine);
				changed();
				if (run.command.kind === "later" || (run.command.kind === "place" && run.command.place !== "inbox")) countHandled(mine.size);
				refreshLists(qc, byMailbox.keys());
			},
			(error: unknown) => {
				settle(mine);
				changed();
				run.onRestore?.();
				refreshLists(qc, byMailbox.keys());
				toasts.add({ title: FAILED[run.command.kind === "place" ? run.command.place : run.command.kind], description: failureReason(error), variant: "error" });
				throw error;
			},
		);
		if (!run.done) {
			sent.catch(() => {});
			return batch;
		}
		const undo = () => {
			const back = new Map<string, ConversationState>();
			for (const [key, state] of before) {
				back.set(key, state);
				pending.set(key, state);
			}
			changed();
			run.onRestore?.();
			// Undo goes out once the command it takes back has landed, so the mailbox always has the batch to undo.
			void sent
				.then(() => Promise.all([batch, ...(run.alsoUndo ?? [])].map((each) => send({ kind: "undo", batch: each }, () => []))))
				.then(
					() => {
						settle(back);
						changed();
						refreshLists(qc, byMailbox.keys());
						if (run.undone) toasts.add({ title: run.undone });
					},
					(error: unknown) => {
						settle(back);
						changed();
						toasts.add({ title: "Couldn’t undo", description: failureReason(error), variant: "error" });
					},
				);
		};
		// The toast mounts after the first paint, so the rows have already moved when it appears.
		requestAnimationFrame(() => setTimeout(() => {
			const id = toasts.add({
				title: run.done,
				actions: [{ children: "Undo", variant: "secondary" as const, size: "sm" as const, onClick: () => { toasts.close(id); undo(); } }],
			});
		}));
		sent.catch(() => {});
		return batch;
	};
}
