import { ledgerArrival, ledgerDraft, repairConversationLedger } from "./conversation-ledger.ts";
import { classifyMessage } from "../lib/classify-message.ts";
import { mailWritingText } from "../lib/ai/writing.ts";
import {
	decideOwed,
	inverseOf,
	placeOnArrival,
	stillAfter,
	transition,
	type ConversationCommand,
	type ConversationState,
	type EventCommand,
	type EventKind,
} from "../../shared/conversation-state.ts";
import type { ActivityActor } from "../lib/activity.ts";
import { appendEvent, eventsOfBatch } from "./events.ts";
import { placeInLists } from "./membership.ts";
import { latestLiveSql, owedFactsOf, readOf, stateOf, waitingTouchedBy } from "./state.ts";

export type Applied = { conversationId: string; seq: number; before: ConversationState | null; after: ConversationState | null };
export type ApplyResult = { batch: string; applied: Applied[] };
/** What a command answers: each conversation it changed, with the event's seq. */
export const changedBy = ({ applied }: ApplyResult) => applied.flatMap(({ conversationId, seq, after }) => (after ? [{ conversationId, seq, state: after }] : []));
export type ApplyInput = { actor: ActivityActor; command: EventCommand; conversationIds: string[]; batch?: string; at?: string; mailboxAddress?: string };

/** A teammate's open of a conversation is recorded once per this long. */
export const REOPEN_MS = 10 * 60_000;

type Entry = {
	conversationId: string; kind: EventKind; command: Record<string, unknown>; before: ConversationState | null;
	after: ConversationState | null; inverse?: ConversationCommand | null; emailId?: string | null; undoes?: number | null;
};

const same = (a: ConversationState, b: ConversationState) =>
	a.place === b.place && a.owed === b.owed && a.read === b.read;

/**
 * The one way conversations change. Each conversation a command touches gets one event (who, what, the state
 * before and after, the command that undoes it) and its state row, in the caller's transaction. A bulk action is one
 * command over many conversations in one batch, so one Undo puts all of them back.
 */
export function apply(sql: SqlStorage, input: ApplyInput, historicalAutomatic?: (mail: string) => string): ApplyResult {
	const { actor, command, batch = crypto.randomUUID(), at = new Date().toISOString() } = input;
	const applied: Applied[] = [];
	const commit = (entry: Entry) => {
		const seq = appendEvent(sql, {
			conversationId: entry.conversationId, batch, kind: entry.kind, actor, emailId: entry.emailId ?? null, command: entry.command,
			before: entry.before, after: entry.after, inverse: entry.inverse ?? null, undoes: entry.undoes ?? null, at,
		});
		if (entry.after && (!entry.before || !same(entry.before, entry.after))) write(sql, entry.conversationId, entry.after, seq);
		if (entry.kind === "arrive" && entry.emailId) ledgerArrival(sql, entry.conversationId, entry.emailId, seq, input.mailboxAddress);
		if (entry.kind === "draft") ledgerDraft(sql, entry.conversationId, seq, input.mailboxAddress);
		applied.push({ conversationId: entry.conversationId, seq, before: entry.before, after: entry.after });
	};
	// Deciding owed answers whatever queued the conversation for settling.
	const decided = (conversationId: string) => sql.exec("DELETE FROM conversation_settle_queue WHERE conversation_id = ?", conversationId);
	const settle = (conversationId: string, reason: string) => {
		decided(conversationId);
		if (!historicalAutomatic) repairConversationLedger(sql, conversationId);
		const before = stateOf(sql, conversationId);
		if (!before) return;
		const after = { ...before, owed: decideOwed(owedFactsOf(sql, conversationId, historicalAutomatic)), read: readOf(sql, conversationId) };
		if (!same(before, after)) commit({ conversationId, kind: "settle", command: { kind: "settle", reason }, before, after });
	};
	const person = (conversationId: string, change: ConversationCommand, undoes: number | null = null) => {
		const before = stateOf(sql, conversationId);
		if (!before) return;
		if (change.kind === "read") {
			const flipped = flipRead(sql, conversationId, change);
			if (!flipped.length) return;
			commit({ conversationId, kind: "read", command: change, before, after: { ...before, read: readOf(sql, conversationId) }, inverse: inverseOf(before, change, flipped), undoes });
			return;
		}
		const after = transition(before, change);
		if (after) commit({ conversationId, kind: change.kind, command: change, before, after, inverse: inverseOf(before, change), undoes });
	};

	const ids = [...new Set(input.conversationIds)];
	switch (command.kind) {
		case "place":
		case "read":
			for (const id of ids) person(id, command);
			break;
		case "undo":
			for (const event of eventsOfBatch(sql, command.batch).reverse()) {
				const current = event.conversationId && stateOf(sql, event.conversationId);
				if (!current || !event.inverse || !event.after || !stillAfter(current, event.after, event.command as ConversationCommand)) continue;
				person(event.conversationId!, event.inverse, event.seq);
			}
			break;
		case "arrive":
			if (command.arrival === "sent") classifyOutbound(sql, command.emailId);
			for (const id of ids) {
				decided(id);
				const before = stateOf(sql, id);
				commit({
					conversationId: id, kind: "arrive", command, emailId: command.emailId, before,
					after: {
						place: placeOnArrival(before?.place ?? null, command.arrival, command.place),
						owed: decideOwed(owedFactsOf(sql, id)), read: readOf(sql, id),
					},
				});
				for (const other of waitingTouchedBy(sql, command.emailId)) settle(other, "answer");
			}
			break;
		case "settle":
			for (const id of ids) settle(id, command.reason);
			break;
		case "open":
			for (const id of ids) {
				const recent = sql.exec(
					"SELECT 1 FROM conversation_events WHERE conversation_id = ? AND kind = 'open' AND actor_id IS ? AND at > ? LIMIT 1",
					id, actor.id ?? null, new Date(Date.parse(at) - REOPEN_MS).toISOString(),
				).toArray().length > 0;
				if (!recent) commit({ conversationId: id, kind: "open", command, before: stateOf(sql, id), after: null });
			}
			break;
		case "draft":
			for (const id of ids) commit({ conversationId: id, kind: "draft", command, emailId: command.emailId, before: stateOf(sql, id), after: null });
			break;
	}
	// Where each touched conversation is listed follows from the change, in the same transaction.
	if (command.kind !== "read" && command.kind !== "open" && command.kind !== "draft") {
		placeInLists(sql, [...ids, ...applied.map((entry) => entry.conversationId)]);
	}
	return { batch, applied };
}

/**
 * Settle every conversation whose facts changed outside apply() (a send's status, a bounce, a message's kind, triage),
 * as triggers queued them. The mailbox calls this before it reads conversations and after any work that changes those
 * facts, so no list ever reads a conversation whose owed is out of date.
 */
export function settleQueued(sql: SqlStorage, reason: "delivery" | "label" | "message" = "delivery"): ApplyResult | null {
	const ids = sql.exec<{ conversation_id: string }>("DELETE FROM conversation_settle_queue RETURNING conversation_id").toArray()
		.map((row) => row.conversation_id);
	return ids.length ? apply(sql, { actor: { kind: "system" }, command: { kind: "settle", reason }, conversationIds: ids }) : null;
}

/** The only write to conversation_state. The guard trigger checks it against the event just appended. */
function write(sql: SqlStorage, conversationId: string, state: ConversationState, seq: number) {
	sql.exec(
		`INSERT INTO conversation_state (conversation_id, place, owed, read, seq) VALUES (?, ?, ?, ?, ?)
			ON CONFLICT(conversation_id) DO UPDATE SET place = excluded.place, owed = excluded.owed, read = excluded.read, seq = excluded.seq`,
		conversationId, state.place, state.owed, state.read ? 1 : 0, seq,
	);
}

/**
 * Mark a conversation's messages read or unread and return the ones that changed. Read covers every message; unread
 * covers what they sent (our own send when there is nothing from them). Undo passes back the exact messages; Mark All
 * Read passes `through`, so mail that arrived after the click stays unread.
 */
function flipRead(sql: SqlStorage, conversationId: string, { read, emailIds, through }: Extract<ConversationCommand, { kind: "read" }>): string[] {
	const ids = emailIds ?? sql.exec<{ id: string }>(
		read
			? "SELECT id FROM emails WHERE COALESCE(thread_id, id) = ?1 AND folder_id NOT IN ('draft', '_cancelled_outbound')"
			: `SELECT id FROM emails WHERE COALESCE(thread_id, id) = ?1 AND folder_id = 'inbox'
				UNION ALL SELECT (${latestLiveSql("?1")}) WHERE NOT EXISTS (SELECT 1 FROM emails WHERE COALESCE(thread_id, id) = ?1 AND folder_id = 'inbox')`,
		conversationId,
	).toArray().map((row) => row.id);
	return sql.exec<{ id: string }>(
		`UPDATE emails SET read = ?2 WHERE id IN (SELECT value FROM json_each(?3)) AND COALESCE(thread_id, id) = ?1
			AND COALESCE(read, 0) <> ?2 AND (?4 IS NULL OR NOT EXISTS (SELECT 1 FROM mailbox_changes arrived
				WHERE arrived.sequence > ?4 AND arrived.resource = 'message' AND arrived.operation = 'created' AND arrived.entity_id = emails.id))
			RETURNING id`,
		conversationId, read ? 1 : 0, JSON.stringify(ids.filter(Boolean)), through ?? null,
	).toArray().map((row) => row.id);
}

function classifyOutbound(sql: SqlStorage, emailId: string) {
	const row = sql.exec<{ sender: string | null; sender_name: string | null; subject: string | null; body: string | null }>(
		"SELECT sender, sender_name, subject, substr(body, 1, 24000) AS body FROM emails WHERE id = ? AND classification IS NULL", emailId,
	).toArray()[0];
	if (!row) return;
	const classification = classifyMessage({
		sender: row.sender ?? "", senderName: row.sender_name ?? undefined, body: mailWritingText(row.body ?? ""), subject: row.subject ?? "",
	}, true);
	sql.exec("UPDATE emails SET classification = ? WHERE id = ?", JSON.stringify(classification), emailId);
}
