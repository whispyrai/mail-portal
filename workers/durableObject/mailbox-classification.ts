import { readConversationLedger } from "./conversation-ledger.ts";
import { reviewLedgerArrival } from "../lib/conversation-evidence-model.ts";
import { readMessageClassification } from "../../shared/message-classification.ts";
import type { Env } from "../types.ts";
import { refineMessageClassification } from "../lib/classify-message-model.ts";
import { AiPaused } from "../lib/ai/usage.ts";
import { mailWritingText } from "../lib/ai/writing.ts";

type Queued = {
	conversation_id: string; email_id: string; attempts: number; latest: string | null;
	classification: string | null; subject: string; body: string; place: string | null;
};

export async function processMessageClassificationQueue(env: Env, storage: DurableObjectStorage, mailboxId: string, warmBrief?: (conversationId: string) => void): Promise<boolean> {
	const sql = storage.sql;
	const batch = sql.exec<Queued>(`
		SELECT q.conversation_id, q.email_id, q.attempts, c.ai_label_email_id AS latest, e.classification, s.place,
			COALESCE(e.subject, '') AS subject, substr(COALESCE(e.body, ''), 1, 6000) AS body
		FROM message_classification_queue q LEFT JOIN conversations c ON c.id = q.conversation_id
		LEFT JOIN emails e ON e.id = q.email_id LEFT JOIN conversation_state s ON s.conversation_id = q.conversation_id
		-- A message is refined after it is understood: one still in the upgrade's backfill waits its turn there.
		WHERE NOT EXISTS (SELECT 1 FROM message_understanding_backfill b WHERE b.email_id = q.email_id)
		ORDER BY q.queued_at LIMIT 8`).toArray();
	for (const item of batch) {
		const done = () => sql.exec("DELETE FROM message_classification_queue WHERE email_id = ?", item.email_id);
		const classification = readMessageClassification(item.classification);
		if (!classification || item.place === "junk" || item.place === "trash") { done(); continue; }
		try {
			const model = classification.needsModelLabel ? await refineMessageClassification(env, mailboxId, {
				id: item.email_id, subject: item.subject, body: mailWritingText(item.body), classification,
			}) : null;
			const result = model ? {
				...classification, label: model.label, needsModelLabel: false,
				critical: classification.critical || model.critical && classification.kind === "notification" && classification.authenticity === "authenticated",
				notice: model.critical && classification.kind === "notification" && classification.authenticity === "authenticated" ? "urgent" : classification.notice,
				outreach: classification.outreach || model.outreach && classification.kind === "person",
			} : classification;
			storage.transactionSync(() => {
				// A send or a delete can interleave with the model request.
				const updated = sql.exec("UPDATE emails SET classification = ? WHERE id = ? AND classification = ? RETURNING id",
					JSON.stringify(result), item.email_id, item.classification).toArray().length > 0;
				done();
				if (!updated) return;
				sql.exec("UPDATE conversations SET ai_label = ?, ai_label_at = ? WHERE id = ? AND ai_label_email_id = ?",
					result.label, new Date().toISOString(), item.conversation_id, item.email_id);
				if (result.label === "needs_reply") sql.exec(`INSERT INTO prepared_reply_queue (conversation_id, email_id, queued_at)
					SELECT id, ai_label_email_id, ?1 FROM conversations WHERE id = ?2 AND ai_label_email_id = ?3
					ON CONFLICT(conversation_id) DO UPDATE SET email_id = excluded.email_id, queued_at = excluded.queued_at`,
					new Date().toISOString(), item.conversation_id, item.email_id);
			});
			if (item.latest === item.email_id && classification.kind === "person") {
				const ledger = readConversationLedger(sql, item.conversation_id);
				if (ledger) {
					const annotation = await reviewLedgerArrival(env, mailboxId, ledger, item.email_id, mailWritingText(item.body), "them", result.label === "needs_reply")
						.catch(() => null);
					if (annotation && (annotation.ask || annotation.commitment || annotation.resolved.length)) {
						sql.exec(`UPDATE emails SET ledger_annotation = ?1 WHERE id = ?2 AND ledger_annotation IS NULL
							AND EXISTS (SELECT 1 FROM conversation_ledger WHERE conversation_id = ?3 AND event_seq = ?4)`,
							JSON.stringify(annotation), item.email_id, item.conversation_id, ledger.eventSeq);
					}
				}
				warmBrief?.(item.conversation_id);
			}
		} catch (error) {
			if (error instanceof AiPaused || item.attempts + 1 >= 3) done();
			else sql.exec("UPDATE message_classification_queue SET attempts = attempts + 1 WHERE email_id = ?", item.email_id);
			if (!(error instanceof AiPaused)) console.error("[classification] model failed", { mailboxId, error: error instanceof Error ? error.name : "UnknownError" });
		}
	}
	return sql.exec("SELECT 1 FROM message_classification_queue LIMIT 1").toArray().length > 0;
}
