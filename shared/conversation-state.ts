import type { AiLabel } from "./conversation.ts";

/**
 * A conversation's state: where it is, who moves next, and whether it is read. The mailbox keeps one row per
 * conversation and changes it only by applying a command, which it records as an event; the app applies the same
 * commands to its own copy while the mailbox answers. Messages keep only what is true of each message.
 */
export const PLACES = ["inbox", "done", "junk", "trash"] as const;
export type Place = (typeof PLACES)[number];

/** Who owes the conversation its next move: us, them, or nobody. A reply is prepared where it is us. */
export const OWED = ["us", "them", "nobody"] as const;
export type Owed = (typeof OWED)[number];

export interface ConversationState {
	place: Place;
	owed: Owed;
	read: boolean;
}

/** The most conversations one request names; a larger selection is sent in parts that share one batch, so one Undo. */
export const MAX_COMMAND_CONVERSATIONS = 500;

/** What a person does to conversations. Each has an exact inverse, so Undo is one more command. */
export type ConversationCommand =
	| { kind: "place"; place: Place }
	/** `through` (a change-feed sequence) leaves alone the messages that arrived after it: Mark All Read. */
	| { kind: "read"; read: boolean; emailIds?: string[]; through?: number };

/** How a new message reaches its conversation: mail from them, mail from them we treat as junk, or mail we send. */
export type Arrival = "received" | "junk" | "sent";

/** What the mailbox itself records: a message arriving, facts changing who owes, a person looking. */
export type SystemCommand =
	| { kind: "arrive"; emailId: string; arrival: Arrival; place?: Place }
	| { kind: "settle"; reason: "label" | "sender" | "delivery" | "answer" | "message" }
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

/** The state a person's move leaves; null when it changes nothing. Read is settled per message by the mailbox. */
export function transition(before: ConversationState, command: Extract<ConversationCommand, { kind: "place" }>): ConversationState | null {
	return command.place === before.place ? null : { ...before, place: command.place };
}

/** The exact inverse of a command that took `before` somewhere; `flipped` are the messages a read command changed. */
export function inverseOf(before: ConversationState, command: ConversationCommand, flipped: string[] = []): ConversationCommand {
	return command.kind === "read" ? { kind: "read", read: !command.read, emailIds: flipped } : { kind: "place", place: before.place };
}

/** Whether a command still has the effect it had: Undo restores only what nobody has changed since. */
export function stillAfter(current: ConversationState, after: ConversationState, command: ConversationCommand) {
	return command.kind === "read" ? current.read === after.read : current.place === after.place;
}

/**
 * Where a new message puts its conversation. Mail from them brings it back to the Inbox from Done and Trash (Junk
 * keeps it); mail we send brings it out of Done, Junk and Trash. A new conversation starts in the Inbox or in Junk.
 * Imported mail is history: it files a new conversation where the import says (`filed`) and leaves an existing one
 * where it is.
 */
export function placeOnArrival(before: Place | null, arrival: Arrival, filed?: Place): Place {
	if (filed) return before ?? (arrival === "junk" ? "junk" : filed);
	if (arrival === "junk" || (arrival === "received" && before === "junk")) return "junk";
	return "inbox";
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
