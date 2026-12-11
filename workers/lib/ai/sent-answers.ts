import { foldArabic, foldArabicTerm } from "../../../shared/arabic-search.ts";
import { Folders } from "../../../shared/folders.ts";
import { isPracticeWriting, mailWritingText } from "./writing.ts";

const common = new Set("about after again already also another been before best could does email from have hello here hope into just know like look looking mail make more much need please regards send sent should some take than that their them then there these they thing think this those time very want were what when where which while will with work would your thanks thank following regards message company فريق ممكن شكرا شكراً عندكم عندنا بالنسبة يكون بخصوص عشان كمان معاك".split(" "));

const terms = (text: string) => (foldArabic(text.toLowerCase()).match(/[\p{L}\p{M}]{3,}/gu) ?? [])
	.filter((word) => !common.has(word));

export type SentAnswerQuery = {
	address: string;
	owner: string | null;
	threadId: string;
	before?: string;
	subject: string;
	body: string;
};

type SentAnswerRow = { id: string; threadId: string; body: string; messageId: string; recipients: string; subject: string };
export type SentAnswer = { subject: string; excerpt: string };

export function readSentAnswers(sql: SqlStorage, input: SentAnswerQuery): SentAnswer[] {
	const subjectTerms = new Set(terms(input.subject).slice(0, 10));
	const unique = [...new Set([...subjectTerms, ...terms(input.body.slice(0, 2000))])].slice(0, 26);
	if (unique.length < 2) return [];
	const query = unique.map((word) => `"${foldArabicTerm(word)}"`).join(" OR ");
	const rows = sql.exec<SentAnswerRow>(`
		SELECT e.id, COALESCE(e.thread_id, e.id) AS threadId, e.subject, e.message_id AS messageId,
		       e.recipient AS recipients, substr(e.body, 1, 12000) AS body
		FROM emails_fts JOIN email_search_docs d ON d.doc = emails_fts.rowid JOIN emails e ON e.id = d.email_id
		WHERE emails_fts MATCH ? AND e.folder_id = ? AND lower(e.sender) = ?
		  AND COALESCE(e.thread_id, e.id) <> ? AND (? IS NULL OR julianday(e.date) < julianday(?))
		  AND (e.in_reply_to IS NOT NULL OR lower(e.subject) LIKE 're:%')
		  AND (e.recipient_memory_origin = 'admin_import' OR EXISTS (
			SELECT 1 FROM outbound_deliveries o
			WHERE o.email_id = e.id AND o.actor_kind = 'user' AND o.kind = 'reply'
			  AND o.sent_at IS NOT NULL AND (? IS NULL OR o.actor_id = ?)
		  ))
		ORDER BY bm25(emails_fts, 2, 0, 0, 1, 0), e.date DESC, e.id DESC LIMIT 30
	`, `{subject body}: (${query})`, Folders.SENT, input.address.toLowerCase(), input.threadId,
		input.before ?? null, input.before ?? null, input.owner, input.owner).toArray();
	const seen = new Set<string>();
	const vocabulary = new Set(unique);
	const ranked = rows.flatMap((row) => {
		if (!row.body || isPracticeWriting(row.recipients, row.messageId)) return [];
		const prose = mailWritingText(row.body);
		const sentence = (prose.match(/[^\n.!?؟]+[.!?؟]*/gu) ?? [])
			.map((part) => ({ part, hits: new Set(terms(part).filter((word) => vocabulary.has(word))).size }))
			.sort((a, b) => b.hits - a.hits)[0];
		const overlap = new Set(terms(prose).filter((word) => vocabulary.has(word)));
		if (!sentence?.hits || overlap.size < 2) return [];
		const subjectHits = new Set(terms(row.subject ?? "").filter((word) => subjectTerms.has(word))).size;
		const start = Math.max(0, prose.indexOf(sentence.part) - 70);
		const excerpt = prose.slice(start, start + 450).trim();
		return [{ row, excerpt, score: overlap.size + 2 * subjectHits }];
	}).sort((a, b) => b.score - a.score);
	return ranked.flatMap(({ row, excerpt }) => {
		if (seen.has(row.threadId) || seen.has(excerpt)) return [];
		seen.add(row.threadId);
		seen.add(excerpt);
		return [{ subject: (row.subject ?? "").slice(0, 160), excerpt }];
	}).slice(0, 3);
}
