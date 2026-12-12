import { Folders } from "../../../shared/folders.ts";
import type { Env } from "../../types.ts";
import { classifyPeopleConversation } from "./conversation.ts";
import { AiPaused } from "./usage.ts";
import { mailWritingText } from "./writing.ts";

/**
 * The triage label of conversation `c` as it reads now: a reply of ours on its way out of the Outbox already answers it,
 * so Needs Reply reads Waiting from Send on (what it becomes once the reply leaves); Undo or a failure takes it back.
 */
export const liveAiLabelSql = (conversation: string) => `CASE WHEN c.ai_label = 'needs_reply' AND EXISTS (
	SELECT 1 FROM emails q JOIN outbound_deliveries d ON d.email_id = q.id
	WHERE COALESCE(q.thread_id, q.id) = +${conversation} AND q.folder_id = '${Folders.OUTBOX}' AND d.status IN ('queued', 'sending', 'retrying')
) THEN 'waiting' ELSE c.ai_label END`;

const BATCH = 8;
const MAX_ATTEMPTS = 3;

type Queued = { conversation_id: string; email_id: string; outgoing: number; attempts: number; category: string | null; latest: string | null; sender: string; senderName: string | null; rawHeaders: string | null; subject: string; body: string };

/**
 * Label the People conversations that live mail touched (the queue is filled by a trigger on
 * every live inbound and accepted outbound message). Mail that needs a reply queues its reply to be prepared.
 * Returns true while work remains.
 * A paused budget leaves the conversation unlabelled; a failing message is dropped after three tries.
 */
export async function processAiLabelQueue(env: Env, sql: SqlStorage, mailboxId: string, warmBrief?: (conversationId: string) => void): Promise<boolean> {
	const batch = sql.exec<Queued>(`
		SELECT q.conversation_id, q.email_id, q.outgoing, q.attempts, e.category, c.ai_label_email_id AS latest, e.sender_name AS senderName, e.raw_headers AS rawHeaders,
			COALESCE(e.sender, '') AS sender, COALESCE(e.subject, '') AS subject, substr(COALESCE(e.body, ''), 1, 6000) AS body
		FROM ai_label_queue q
		LEFT JOIN conversations c ON c.id = q.conversation_id
		LEFT JOIN emails e ON e.id = q.email_id
		ORDER BY q.queued_at LIMIT ?`, BATCH).toArray();
	for (const item of batch) {
		const done = () => sql.exec("DELETE FROM ai_label_queue WHERE conversation_id = ? AND email_id = ?", item.conversation_id, item.email_id);
		if (item.category !== "people" || item.latest !== item.email_id) {
			done();
			continue;
		}
		if (item.outgoing === 0) warmBrief?.(item.conversation_id);
		try {
			const result = await classifyPeopleConversation(env, {
				mailboxId, category: "people", outgoing: item.outgoing === 1,
				newest: { id: item.email_id, sender: item.sender, senderName: item.senderName ?? undefined, rawHeaders: item.rawHeaders, subject: item.subject, body: mailWritingText(item.body) },
			});
			sql.exec("UPDATE conversations SET ai_label = ?, ai_label_at = ? WHERE id = ? AND ai_label_email_id = ?", result?.label ?? null, new Date().toISOString(), item.conversation_id, item.email_id);
			done();
			if (!item.outgoing && result?.label === "needs_reply") {
				sql.exec(`INSERT INTO prepared_reply_queue (conversation_id, email_id, queued_at) VALUES (?, ?, ?)
					ON CONFLICT(conversation_id) DO UPDATE SET email_id = excluded.email_id, queued_at = excluded.queued_at`,
				item.conversation_id, item.email_id, new Date().toISOString());
			}
		} catch (error) {
			if (error instanceof AiPaused || item.attempts + 1 >= MAX_ATTEMPTS) done();
			else sql.exec("UPDATE ai_label_queue SET attempts = attempts + 1 WHERE conversation_id = ? AND email_id = ?", item.conversation_id, item.email_id);
			if (!(error instanceof AiPaused)) console.error("[ai-label] classification failed", { mailboxId, error: error instanceof Error ? error.message : String(error) });
		}
	}
	return sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM ai_label_queue").one().n > 0;
}
