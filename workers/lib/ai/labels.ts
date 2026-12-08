import type { Env } from "../../types.ts";
import { classifyPeopleConversation } from "./conversation.ts";
import { AiPaused } from "./usage.ts";
import { mailWritingText } from "./writing.ts";

const BATCH = 8;
const MAX_ATTEMPTS = 3;

type Queued = { conversation_id: string; email_id: string; outgoing: number; attempts: number; category: string | null; sender: string; subject: string; body: string };

/**
 * Label the People conversations that live mail touched (the queue is filled by a trigger on
 * every live inbound and accepted outbound message). Returns true while work remains.
 * A paused budget leaves the conversation unlabelled; a failing message is dropped after three tries.
 */
export async function processAiLabelQueue(env: Env, sql: SqlStorage, mailboxId: string): Promise<boolean> {
	const batch = sql.exec<Queued>(`
		SELECT q.conversation_id, q.email_id, q.outgoing, q.attempts, c.category,
			COALESCE(e.sender, '') AS sender, COALESCE(e.subject, '') AS subject, substr(COALESCE(e.body, ''), 1, 6000) AS body
		FROM ai_label_queue q
		LEFT JOIN conversations c ON c.id = q.conversation_id
		LEFT JOIN emails e ON e.id = q.email_id
		ORDER BY q.queued_at LIMIT ?`, BATCH).toArray();
	for (const item of batch) {
		const done = () => sql.exec("DELETE FROM ai_label_queue WHERE conversation_id = ? AND email_id = ?", item.conversation_id, item.email_id);
		if (item.category !== "people") {
			done();
			continue;
		}
		try {
			const result = await classifyPeopleConversation(env, {
				mailboxId, category: "people", outgoing: item.outgoing === 1,
				newest: { id: item.email_id, sender: item.sender, subject: item.subject, body: mailWritingText(item.body) },
			});
			if (result) sql.exec("UPDATE conversations SET ai_label = ?, ai_label_at = ? WHERE id = ?", result.label, new Date().toISOString(), item.conversation_id);
			done();
		} catch (error) {
			if (error instanceof AiPaused || item.attempts + 1 >= MAX_ATTEMPTS) done();
			else sql.exec("UPDATE ai_label_queue SET attempts = attempts + 1 WHERE conversation_id = ?", item.conversation_id);
			if (!(error instanceof AiPaused)) console.error("[ai-label] classification failed", { mailboxId, error: error instanceof Error ? error.message : String(error) });
		}
	}
	return sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM ai_label_queue").one().n > 0;
}
