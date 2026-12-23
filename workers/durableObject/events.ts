import type { ConversationCommand, ConversationEvent, ConversationState, EventKind } from "../../shared/conversation-state.ts";
import { Folders } from "../../shared/folders.ts";
import type { MailArrival, MailboxFeed, TeammateActivity } from "../../shared/mailbox-change-feed.ts";
import { identityHash, messageIdentitySql } from "../../shared/message-identity.ts";
import { RecipientMemoryOrigins } from "../../shared/recipient-suggestions.ts";
import type { ActivityActor } from "../lib/activity.ts";
import { senderDisplaySql } from "../lib/list-projection.ts";

/**
 * The mailbox's event log: every change to a conversation, who made it, the state before and after, and the command
 * that undoes it. Append-only; an Undo is one more event. Team Health, teammate activity ("Ibrahem replied 2 h ago")
 * and the live feed are reads of it.
 */
export type StoredEvent = {
	seq: number;
	conversationId: string | null;
	batch: string;
	kind: EventKind;
	actor: ActivityActor;
	emailId: string | null;
	command: Record<string, unknown>;
	before: ConversationState | null;
	after: ConversationState | null;
	inverse: ConversationCommand | null;
	undoes: number | null;
	at: string;
};

type EventRow = {
	seq: number; conversation_id: string | null; batch: string; kind: EventKind; actor_kind: ActivityActor["kind"]; actor_id: string | null;
	email_id: string | null; command: string; before: string | null; after: string | null; inverse: string | null; undoes: number | null; at: string;
};

const EVENT_COLUMNS = "seq, conversation_id, batch, kind, actor_kind, actor_id, email_id, command, before, after, inverse, undoes, at";
const parse = <T>(value: string | null) => (value === null ? null : (JSON.parse(value) as T));

function fromRow(row: EventRow): StoredEvent {
	return {
		seq: row.seq,
		conversationId: row.conversation_id,
		batch: row.batch,
		kind: row.kind,
		actor: { kind: row.actor_kind, ...(row.actor_id ? { id: row.actor_id } : {}) },
		emailId: row.email_id,
		command: JSON.parse(row.command),
		before: parse(row.before),
		after: parse(row.after),
		inverse: parse(row.inverse),
		undoes: row.undoes,
		at: row.at,
	};
}

/** The state as the log stores it: fixed key order, so the guard on conversation_state can read it field by field. */
export const stateJson = (state: ConversationState | null) =>
	state && JSON.stringify({ place: state.place, owed: state.owed, read: state.read });

export function appendEvent(sql: SqlStorage, event: Omit<StoredEvent, "seq">): number {
	return sql.exec<{ seq: number }>(
		`INSERT INTO conversation_events (conversation_id, batch, kind, actor_kind, actor_id, email_id, command, before, after, inverse, undoes, at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING seq`,
		event.conversationId, event.batch, event.kind, event.actor.kind, event.actor.id ?? null, event.emailId,
		JSON.stringify(event.command), stateJson(event.before), stateJson(event.after),
		event.inverse && JSON.stringify(event.inverse), event.undoes, event.at,
	).one().seq;
}

export function eventsOfBatch(sql: SqlStorage, batch: string): StoredEvent[] {
	return sql.exec<EventRow>(`SELECT ${EVENT_COLUMNS} FROM conversation_events WHERE batch = ? ORDER BY seq`, batch).toArray().map(fromRow);
}

/** The events the feed names, as the app reads them. */
export function eventsBySeq(sql: SqlStorage, seqs: number[]): ConversationEvent[] {
	if (!seqs.length) return [];
	return sql.exec<EventRow>(
		`SELECT ${EVENT_COLUMNS} FROM conversation_events WHERE seq IN (SELECT value FROM json_each(?)) ORDER BY seq`,
		JSON.stringify(seqs),
	).toArray().map((row) => ({
		seq: row.seq, conversationId: row.conversation_id, batch: row.batch, kind: row.kind,
		actorId: row.actor_id, emailId: row.email_id, after: parse(row.after), at: row.at,
	}));
}

/** An arrival older than this is history to someone coming back to the tab, as it is to a device a push reaches late. */
const ARRIVAL_SPAN_MS = 5 * 60_000;

/** The live mail among these events whose conversation is in the Inbox, oldest first. Imported and restored mail never announces itself. */
export function arrivalsBySeq(sql: SqlStorage, seqs: number[], now: number): MailArrival[] {
	if (!seqs.length) return [];
	return sql.exec<{ identity: string; sender: string; subject: string | null }>(
		`SELECT ${messageIdentitySql("e")} AS identity, ${senderDisplaySql("e")} AS sender, e.subject FROM conversation_events ev
			JOIN emails e ON e.id = ev.email_id AND e.folder_id = '${Folders.INBOX}' AND e.recipient_memory_origin = '${RecipientMemoryOrigins.LIVE_INBOUND}'
			JOIN conversation_state s ON s.conversation_id = ev.conversation_id AND s.place = '${Folders.INBOX}'
			WHERE ev.kind = 'arrive' AND ev.at > ?2 AND ev.seq IN (SELECT value FROM json_each(?1)) ORDER BY ev.seq`,
		JSON.stringify(seqs), new Date(now - ARRIVAL_SPAN_MS).toISOString(),
	).toArray().map(({ identity, ...row }) => ({ message: identityHash(identity), ...row }));
}

/** Every conversation's state, rebuilt by folding the log in order: what conversation_state must equal. */
export function replayState(sql: SqlStorage): Map<string, ConversationState> {
	const state = new Map<string, ConversationState>();
	for (const row of sql.exec<{ conversation_id: string; after: string }>(
		"SELECT conversation_id, after FROM conversation_events WHERE conversation_id IS NOT NULL AND after IS NOT NULL ORDER BY seq",
	)) {
		const { place, owed, read } = JSON.parse(row.after) as ConversationState;
		state.set(row.conversation_id, { place, owed, read });
	}
	return state;
}

/** Who sent each of these messages, where a person did: the actor of the event that brought it in. */
export function sentBy(sql: SqlStorage, emailIds: string[]): Map<string, string> {
	if (!emailIds.length) return new Map();
	return new Map(sql.exec<{ email_id: string; actor_id: string }>(
		`SELECT email_id, actor_id FROM conversation_events
			WHERE kind = 'arrive' AND actor_kind = 'user' AND email_id IN (SELECT value FROM json_each(?))`,
		JSON.stringify(emailIds),
	).toArray().map((row) => [row.email_id, row.actor_id]));
}

/** Opens older than this no longer tell anyone who is on a conversation; replies older than this are the conversation's history. */
const OPENS_SPAN_MS = 24 * 60 * 60_000;
const REPLIES_SPAN_MS = 7 * 24 * 60 * 60_000;
const MAX_ACTIVITY = 200;

export type ActivityRow = { conversationId: string; userId: string; kind: TeammateActivity["kind"]; at: string };
/** A mailbox's feed slice as the mailbox writes it: activity by user id, named by the feed route. */
export type MailboxFeedSlice = Omit<MailboxFeed, "activity"> & { activity?: { version: string; rows: ActivityRow[] } };

/**
 * What teammates did in conversations, read from the log: who opened which in the last day, whose unsent drafts sit
 * where, and who replied in the last week, newest first, with a version that changes whenever the list does.
 */
export function readActivity(sql: SqlStorage, now: number): { version: string; rows: ActivityRow[] } {
	const rows = sql.exec<ActivityRow>(
		`SELECT conversation_id AS conversationId, actor_id AS userId, 'opened' AS kind, MAX(at) AS at FROM conversation_events
			WHERE kind = 'open' AND at > ?1 AND actor_kind = 'user' AND actor_id IS NOT NULL GROUP BY conversation_id, actor_id
		UNION ALL
		SELECT ev.conversation_id, ev.actor_id, 'draft', MAX(e.date) FROM emails e
			JOIN conversation_events ev ON ev.email_id = e.id AND ev.kind = 'draft' AND ev.actor_kind = 'user'
			WHERE e.folder_id = '${Folders.DRAFT}' AND ev.actor_id IS NOT NULL GROUP BY 1, 2
		UNION ALL
		SELECT ev.conversation_id, ev.actor_id, 'replied', MAX(ev.at) FROM conversation_events ev
			JOIN emails e ON e.id = ev.email_id AND e.folder_id = '${Folders.SENT}'
			WHERE ev.kind = 'arrive' AND ev.at > ?2 AND ev.actor_kind = 'user' AND ev.actor_id IS NOT NULL GROUP BY 1, 2
		ORDER BY at DESC LIMIT ${MAX_ACTIVITY}`,
		new Date(now - OPENS_SPAN_MS).toISOString(), new Date(now - REPLIES_SPAN_MS).toISOString(),
	).toArray();
	let hash = 2166136261;
	for (const row of rows) for (const char of `${row.conversationId}\n${row.userId}\n${row.kind}\n${row.at}\n`) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
	return { version: (hash >>> 0).toString(36), rows };
}

export type AdminActivityRow = {
	id: string; actor_id: string; action: string; detail: string | number | null; occurred_at: string; email_id: string | null; subject: string | null;
	/** How many conversations the one action covered. */
	conversations: number;
};

/**
 * What these administrators did in a mailbox (never its own person), newest first: their commands on conversations,
 * the mail they sent, the drafts they started and the team changes recorded here, all from the log, plus the drafts
 * they discarded and sends they cancelled, from the delivery and cleanup trail. One action is one row however many
 * conversations it covered; the moves that blocking a sender made are that block's row.
 */
export function readAdminActivity(sql: SqlStorage, actorIds: string[], ownerId: string | null, before: string | null, limit: number): AdminActivityRow[] {
	return sql.exec<AdminActivityRow>(
		`SELECT 'event:' || MAX(ev.seq) AS id, ev.actor_id,
			CASE WHEN ev.undoes IS NOT NULL THEN 'undo'
				WHEN ev.kind = 'place' THEN 'place:' || json_extract(ev.command, '$.place')
				WHEN ev.kind = 'read' THEN CASE WHEN json_extract(ev.command, '$.read') THEN 'read' ELSE 'unread' END
				WHEN ev.kind = 'arrive' THEN CASE WHEN e.in_reply_to IS NULL THEN 'sent' ELSE 'replied' END
				WHEN ev.kind = 'history' THEN json_extract(ev.command, '$.action')
				WHEN ev.kind = 'team' THEN CASE WHEN json_extract(ev.command, '$.kind') = 'sender' THEN 'sender' ELSE 'team' END
				ELSE ev.kind END AS action,
			CASE ev.kind WHEN 'team' THEN COALESCE(json_extract(ev.command, '$.action'), json_extract(ev.command, '$.decision'))
				WHEN 'history' THEN json_extract(ev.command, '$.metadata.read') END AS detail,
			ev.at AS occurred_at, e.id AS email_id, e.subject, COUNT(*) AS conversations
		FROM conversation_events ev
		LEFT JOIN conversations c ON c.id = ev.conversation_id
		LEFT JOIN emails e ON e.id = COALESCE(ev.email_id, c.latest_email_id)
		WHERE ev.actor_kind = 'user' AND ev.actor_id IN (SELECT value FROM json_each(?1)) AND ev.actor_id IS NOT ?2
			AND ev.kind IN ('place', 'later', 'read', 'arrive', 'draft', 'history', 'team')
			AND (ev.kind <> 'arrive' OR e.folder_id = '${Folders.SENT}')
			AND (?3 IS NULL OR ev.at < ?3)
			AND NOT (ev.kind = 'place' AND EXISTS (SELECT 1 FROM conversation_events block
				WHERE block.batch = COALESCE((SELECT undone.batch FROM conversation_events undone WHERE undone.seq = ev.undoes), ev.batch)
					AND block.kind = 'team'))
		GROUP BY ev.batch, ev.actor_id, action, detail
		UNION ALL
		SELECT a.id, a.actor_id, a.action, NULL, a.occurred_at, e.id, e.subject, 1 FROM activity_events a
		LEFT JOIN emails e ON e.id = CASE a.entity_type WHEN 'email' THEN a.entity_id
			WHEN 'outbound_delivery' THEN json_extract(a.metadata_json, '$.emailId') END
		WHERE a.actor_kind = 'user' AND a.action IN ('draft_discarded', 'outbound_cancelled_recovered_as_draft')
			AND a.actor_id IN (SELECT value FROM json_each(?1)) AND a.actor_id IS NOT ?2
			AND (?3 IS NULL OR a.occurred_at < ?3)
		ORDER BY occurred_at DESC, id DESC LIMIT ?4`,
		JSON.stringify(actorIds), ownerId, before, limit,
	).toArray();
}
