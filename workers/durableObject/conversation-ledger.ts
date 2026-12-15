import type { ConversationLedger, LedgerView } from "../../shared/conversation-ledger.ts";
import type { Owed } from "../../shared/conversation-state.ts";
import { readMessageClassification } from "../../shared/message-classification.ts";
import { addMessageEvidence, applyLedgerAnnotation, emptyLedger, type LedgerAnnotation } from "../lib/conversation-evidence.ts";
import { emailAddress } from "../lib/ai/replyable-mail.ts";
import { mailWritingText } from "../lib/ai/writing.ts";

type LedgerMail = {
	id: string; date: string | null; sender: string | null; sender_name: string | null;
	body: string | null; folder_id: string; recipient: string | null; classification: string | null; ledger_annotation: string | null; actor_id: string | null;
};

const evidenceColumns = `e.id, e.date, e.sender, e.sender_name, substr(e.body, 1, 24000) AS body,
	e.folder_id, e.recipient, e.classification, e.ledger_annotation,
	(SELECT ev.actor_id FROM conversation_events ev WHERE ev.email_id = e.id AND ev.kind = 'arrive' AND ev.actor_kind = 'user' ORDER BY ev.seq DESC LIMIT 1) AS actor_id`;

function fold(ledger: ConversationLedger, row: LedgerMail) {
	const classification = readMessageClassification(row.classification);
	const outgoing = row.folder_id === "sent";
	const sender = emailAddress(row.sender ?? "");
	const recipient = emailAddress(row.recipient ?? "");
	ledger.mailbox ??= (outgoing ? sender : recipient) || null;
	if (!outgoing && classification?.kind !== "person") return;
	const by = outgoing ? "us" : "them";
	const author = {
		address: sender,
		...(row.actor_id ? { actorId: row.actor_id } : {}),
		name: row.sender_name || (/^\s*"?(.+?)"?\s*<[^<>]+>\s*$/.exec(row.sender ?? "")?.[1] ?? null),
		company: classification?.company ?? null,
		role: classification?.role ?? null,
	};
	addMessageEvidence(ledger, {
		id: row.id, at: row.date ?? "", by, author,
		recipient: row.recipient ?? "", body: mailWritingText(row.body ?? ""), rosterName: row.actor_id ? author.name : null,
	});
	if (row.ledger_annotation) {
		const body = mailWritingText(row.body ?? "");
		const annotation = JSON.parse(row.ledger_annotation) as LedgerAnnotation;
		const supported = (cite: LedgerAnnotation["ask"]) => !!cite && body.slice(cite.start, cite.end) === cite.text;
		applyLedgerAnnotation(ledger, { by, author }, {
			ask: supported(annotation.ask) ? annotation.ask : null,
			commitment: supported(annotation.commitment) ? annotation.commitment : null,
			resolved: annotation.resolved.filter(({ evidence }) => supported(evidence)),
		});
	}
}

function write(sql: SqlStorage, conversationId: string, ledger: ConversationLedger, eventSeq: number) {
	sql.exec(`INSERT INTO conversation_ledger (conversation_id, data, event_seq) VALUES (?, ?, ?)
		ON CONFLICT(conversation_id) DO UPDATE SET data = excluded.data, event_seq = excluded.event_seq`,
		conversationId, JSON.stringify(ledger), eventSeq);
}

export function rebuildConversationLedger(sql: SqlStorage, conversationId: string, eventSeq: number, mailbox?: string) {
	const messages = sql.exec<LedgerMail>(`SELECT ${evidenceColumns} FROM emails e
		WHERE COALESCE(e.thread_id, e.id) = +? AND e.folder_id IN ('inbox', 'sent') ORDER BY e.date, e.id`, conversationId);
	const ledger = emptyLedger(mailbox ?? null);
	for (const row of messages) fold(ledger, row);
	write(sql, conversationId, ledger, eventSeq);
	sql.exec("DELETE FROM conversation_ledger_dirty WHERE conversation_id = ?", conversationId);
}

export function ledgerDraft(sql: SqlStorage, conversationId: string, eventSeq: number, mailbox?: string) {
	sql.exec("INSERT INTO conversation_ledger (conversation_id, data, event_seq) VALUES (?, ?, ?) ON CONFLICT(conversation_id) DO NOTHING",
		conversationId, JSON.stringify(emptyLedger(mailbox ?? null)), eventSeq);
}

export function ledgerArrival(sql: SqlStorage, conversationId: string, emailId: string, seq: number, mailbox?: string) {
	const row = sql.exec<LedgerMail>(`SELECT ${evidenceColumns} FROM emails e WHERE e.id = ? AND e.folder_id IN ('inbox', 'sent')`, emailId).toArray()[0];
	const prior = sql.exec<{ data: string; dirty: number }>(`SELECT data,
		EXISTS(SELECT 1 FROM conversation_ledger_dirty d WHERE d.conversation_id = l.conversation_id) AS dirty
		FROM conversation_ledger l WHERE conversation_id = ?`, conversationId).toArray()[0];
	const ledger = prior ? JSON.parse(prior.data) as ConversationLedger : emptyLedger(mailbox ?? null);
	if (prior?.dirty || row && ledger.latest && ((row.date ?? "") < ledger.latest.at ||
		(row.date === ledger.latest.at && row.id <= ledger.latest.id))) return rebuildConversationLedger(sql, conversationId, seq, mailbox ?? ledger.mailbox ?? undefined);
	if (row) fold(ledger, row);
	write(sql, conversationId, ledger, seq);
}

export function repairConversationLedger(sql: SqlStorage, conversationId: string) {
	if (!sql.exec("SELECT 1 FROM conversation_ledger_dirty WHERE conversation_id = ?", conversationId).toArray().length) return;
	if (!sql.exec("SELECT 1 FROM conversations WHERE id = ?", conversationId).toArray().length) {
		sql.exec("DELETE FROM conversation_ledger_dirty WHERE conversation_id = ?", conversationId);
		return;
	}
	const row = sql.exec<{ event_seq: number; mailbox: string | null }>(`SELECT
		COALESCE((SELECT MAX(seq) FROM conversation_events WHERE conversation_id = ?1), 0) AS event_seq,
		(SELECT json_extract(data, '$.mailbox') FROM conversation_ledger WHERE conversation_id = ?1) AS mailbox`, conversationId).one();
	rebuildConversationLedger(sql, conversationId, row.event_seq, row.mailbox ?? undefined);
}

export function readConversationLedger(sql: SqlStorage, id: string, mailbox?: string): LedgerView | null {
	const row = sql.exec<{ data: string; event_seq: number; owed: Owed | null }>(`SELECT l.data, l.event_seq, s.owed
		FROM conversation_ledger l LEFT JOIN conversation_state s USING (conversation_id)
		WHERE l.conversation_id = COALESCE((SELECT COALESCE(thread_id, id) FROM emails WHERE id = ?1), ?1)`, id).toArray()[0];
	if (!row) return null;
	const data = JSON.parse(row.data) as ConversationLedger;
	return { ...data, mailbox: mailbox ?? data.mailbox, eventSeq: row.event_seq, owed: row.owed ?? "nobody" };
}
