/**
 * One contract for every long piece of work the mailbox does for someone: a send, a send to many people, an AI draft,
 * a Brief. Each is one server row in the mailbox (table `operations`), and every toast, row badge and status line is a
 * view of that row. The worker and the app import this file; neither keeps its own copy.
 */

export const OPERATION_KINDS = ["send", "campaign", "draft", "brief"] as const;
export type OperationKind = (typeof OPERATION_KINDS)[number];

export const OPERATION_STATES = ["queued", "running", "done", "failed", "cancelled"] as const;
export type OperationState = (typeof OPERATION_STATES)[number];

/**
 * The only moves an operation makes. A send waits (queued, Undo open), goes (running), and lands (done) or fails; a
 * provider retry puts it back in the queue; a bounce after it landed fails it; a failure sent again queues it, and a
 * failure the provider later proves was delivered lands. A campaign reopens when its failed copies are sent again.
 * Cancelled is final.
 */
export const OPERATION_TRANSITIONS: Readonly<Record<OperationState, readonly OperationState[]>> = {
	queued: ["running", "done", "failed", "cancelled"],
	running: ["queued", "done", "failed", "cancelled"],
	done: ["running", "failed"],
	failed: ["queued", "running", "done"],
	cancelled: [],
};

export function canMove(from: OperationState, to: OperationState): boolean {
	return from === to || OPERATION_TRANSITIONS[from].includes(to);
}

export interface Operation {
	id: string;
	mailboxId: string;
	kind: OperationKind;
	/**
	 * What it is about: the conversation a send, draft or Brief lands in, the campaign, or, for an AI draft or rewrite in
	 * a composer that answers no conversation, that composer's draft.
	 */
	subject: { kind: "conversation" | "campaign" | "draft"; id: string };
	/** The message a send places in its conversation. */
	emailId: string | null;
	state: OperationState;
	/** Who or what it is for, in the words its toast and row use: a send's recipients, a campaign's subject. */
	title: string;
	/** n of m, where counting means something (a campaign's copies). `failed` are among the finished ones. */
	progress: { done: number; total: number; failed: number } | null;
	/** Why it failed and whether pressing Retry can help. Present only while failed. */
	error: { code: string; retryable: boolean } | null;
	/**
	 * When it changes on its own, as the server set it: a queued send leaves (Undo closes), a scheduled send goes, a
	 * draft gives up. The app counts down to it and never keeps a clock of its own.
	 */
	deadlineAt: string | null;
	/** The deadline is a Send Later time the person chose, not the Undo window. */
	scheduled: boolean;
	/** A failed send fixed and sent again: the operation of that resend, whose outcome this one now reads as. */
	resentAs: string | null;
	actor: { kind: string; id: string | null };
	createdAt: string;
	updatedAt: string;
}

/** Still moving: someone may be waiting on it. */
export const inFlight = (operation: Pick<Operation, "state">) =>
	operation.state === "queued" || operation.state === "running";

/** Undo holds a send only while it waits in the mailbox. */
export function canUndo(operation: Pick<Operation, "kind" | "state" | "deadlineAt">, now = Date.now()): boolean {
	if (operation.kind !== "send" || operation.state !== "queued") return false;
	return operation.deadlineAt !== null && Date.parse(operation.deadlineAt) > now;
}

/** A campaign can be stopped while copies are still to go. */
export const canStop = (operation: Pick<Operation, "kind" | "state">) => operation.kind === "campaign" && inFlight(operation);

/** A failure the person has to see to: not one a resend already answered. */
export const needsAttention = (operation: Pick<Operation, "state" | "resentAs">) =>
	operation.state === "failed" && operation.resentAs === null;

/** Operations that finish within this long of a read are still sent to the app, so a toast or row can say how they ended. */
export const RECENT_OPERATION_MS = 24 * 60 * 60_000;
