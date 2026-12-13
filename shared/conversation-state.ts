import type { AiLabel } from "./conversation.ts";

/**
 * A conversation's state: where it is, who moves next, and whether it is read. The mailbox keeps one row per
 * conversation and changes it only by applying a command, which it records as an event; the app applies the same
 * commands to its own copy while the mailbox answers. Messages keep only what is true of each message.
 */
export const PLACES = ["inbox", "later", "done", "junk", "trash"] as const;
export type Place = (typeof PLACES)[number];

/** Who owes the conversation its next move: us (Needs You), them (Waiting on Them), or nobody. */
export const OWED = ["us", "them", "nobody"] as const;
export type Owed = (typeof OWED)[number];

export interface ConversationState {
	place: Place;
	owed: Owed;
	read: boolean;
	/** When a conversation in Later comes back to the Inbox; null anywhere else. */
	laterUntil: string | null;
}

/** The most conversations one request names; a larger selection is sent in parts that share one batch, so one Undo. */
export const MAX_COMMAND_CONVERSATIONS = 500;

/** What a person does to conversations. Each has an exact inverse, so Undo is one more command. */
export type ConversationCommand =
	| { kind: "place"; place: Exclude<Place, "later"> }
	| { kind: "later"; until: string }
	| { kind: "read"; read: boolean; emailIds?: string[] };

/** How a new message reaches its conversation: mail from them, mail from them we treat as junk, or mail we send. */
export type Arrival = "received" | "junk" | "sent";

/** What the mailbox itself records: a message arriving, facts changing who owes, a Later time passing, a person looking. */
export type SystemCommand =
	| { kind: "arrive"; emailId: string; arrival: Arrival; place?: Place }
	| { kind: "settle"; reason: "label" | "sender" | "delivery" | "answer" | "message" }
	| { kind: "due" }
	| { kind: "open" }
	| { kind: "draft"; emailId: string }
	| { kind: "undo"; batch: string };

export type EventCommand = ConversationCommand | SystemCommand;
export type EventKind = EventCommand["kind"] | "migrate" | "history" | "team";

/** One entry of a conversation's history as the app reads it: what happened, who did it, and the state it left. */
export interface ConversationEvent {
	seq: number;
	conversationId: string | null;
	batch: string;
	kind: EventKind;
	actorId: string | null;
	emailId: string | null;
	after: ConversationState | null;
	at: string;
}

export const isPlace = (value: unknown): value is Place => PLACES.includes(value as Place);

/** The place a person's command leaves; null when it changes nothing. Read is settled per message by the mailbox. */
export function transition(before: ConversationState, command: Exclude<ConversationCommand, { kind: "read" }>): ConversationState | null {
	const after: ConversationState = command.kind === "later"
		? { ...before, place: "later", laterUntil: command.until }
		: { ...before, place: command.place, laterUntil: null };
	return after.place === before.place && after.laterUntil === before.laterUntil ? null : after;
}

/** The exact inverse of a command that took `before` somewhere; `flipped` are the messages a read command changed. */
export function inverseOf(before: ConversationState, command: ConversationCommand, flipped: string[] = []): ConversationCommand {
	if (command.kind === "read") return { kind: "read", read: !command.read, emailIds: flipped };
	return before.place === "later" && before.laterUntil
		? { kind: "later", until: before.laterUntil }
		: { kind: "place", place: before.place === "later" ? "inbox" : before.place };
}

/** Whether a command still has the effect it had: Undo restores only what nobody has changed since. */
export function stillAfter(current: ConversationState, after: ConversationState, command: ConversationCommand) {
	return command.kind === "read" ? current.read === after.read : current.place === after.place && current.laterUntil === after.laterUntil;
}

/**
 * Where a new message puts its conversation. Mail from them brings it back to the Inbox from Done, Later and Trash
 * (Junk keeps it); mail we send brings it out of Done, Junk and Trash and leaves a Later alone. A new conversation
 * starts in the Inbox or in Junk. Imported mail is history: it files a new conversation where the import says
 * (`filed`) and leaves an existing one where it is.
 */
export function placeOnArrival(before: Place | null, arrival: Arrival, filed?: Place): Place {
	if (filed) return before ?? (arrival === "junk" ? "junk" : filed);
	if (arrival === "junk") return "junk";
	if (!before) return "inbox";
	if (arrival === "received") return before === "junk" ? "junk" : "inbox";
	return before === "later" ? "later" : "inbox";
}

/** The facts owed is decided from: the conversation's newest message that is not a draft and not a failed send. */
export type OwedFacts =
	| null
	| { ours: true; awaitingReply: boolean }
	| { ours: false; machine: boolean; label: AiLabel | null; allowed: boolean };

/**
 * Who owes the next move, decided here and nowhere else. Our message last: them, while it is the kind that waits on
 * an answer (to a person, not a report or a campaign copy) and nothing answered or bounced it. Theirs last: us when a
 * person needs an answer (triage says so or has not said yet, or the sender is allowed); machine mail and finished
 * exchanges owe nothing.
 */
export function decideOwed(latest: OwedFacts): Owed {
	if (!latest) return "nobody";
	if (latest.ours) return latest.awaitingReply ? "them" : "nobody";
	if (latest.machine) return "nobody";
	if (latest.allowed) return "us";
	return latest.label === "fyi" || latest.label === "waiting" ? "nobody" : "us";
}
