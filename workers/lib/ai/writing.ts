import { decodeHtmlEntities } from "../../../shared/html-entities.ts";
import type { Env } from "../../types.ts";
import { resolveBrand } from "../../routes/brand.ts";
import { COMPANY_NOTES, type CompanyNotes } from "../prompts.ts";
import { z } from "zod";

export const companySchema = z.object({
	whatWeDo: z.string().trim().max(800),
	whoWeWriteTo: z.string().trim().max(800),
	neverSay: z.string().trim().max(800),
	rulesForFirstReplies: z.string().trim().max(1200).optional(),
	tone: z.string().trim().max(1200).optional(),
	facts: z.string().trim().max(1200),
}).strict();

export type SentWriting = { messageId?: string; id: string; subject: string; body: string; recipients: string; threadId?: string };
export function isPracticeWriting(recipients?: string | null, messageId?: string | null) {
	return /(?:@|\.)practice\.invalid(?=$|[>\s,;])/i.test(`${recipients ?? ""} ${messageId ?? ""}`);
}
export type SentWritingHistory = { total: number; samples: SentWriting[] };
export function mailWritingText(value: string) {
	// A body read in part can stop inside its <style>: what is left of it is markup, never words.
	const text = decodeHtmlEntities(value.replace(/<(head|style|script|blockquote)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/gi, "")
		.replace(/<br\b[^>]*>|<\/(?:div|li|tr|h[1-6])\s*>/gi, "\n")
		.replace(/<\/p\s*>/gi, "\n\n").replace(/<(?:\/?[a-z][\w:-]*(?=[\s/>])|!)[^>]*>/gi, ""))
		.replace(/[\u00ad\u034f\u200b\ufeff]/g, "")
		.replace(/\r\n?/g, "\n").replace(/[ \t]+/g, " ").replace(/ *\n */g, "\n").replace(/\n{3,}/g, "\n\n").trim();
	const quote = /(?:^|\n)(?:[^\n]{0,250}\bwrote:\s*\n(?=>)|-{2,}\s*(?:Original Message|Forwarded message)\s*-{2,}|>[^\n]*\n>|From:[^\n]*\n\s*(?:Sent|Date):[^\n]*\n\s*To:)/im.exec(text);
	return quote ? text.slice(0, quote.index).trim() : text;
}

export function readOwnSentWriting(sql: SqlStorage, userId: string): SentWritingHistory {
	const args = "FROM outbound_deliveries d WHERE d.actor_id = ? AND d.actor_kind = 'user' AND d.sent_at IS NOT NULL AND d.kind != 'bulk'";
	const total = sql.exec<{ total: number }>(`SELECT COUNT(*) AS total ${args}`, userId).one().total;
	const samples = sql.exec<SentWriting>(`
		SELECT e.id, e.message_id AS messageId, COALESCE(e.subject, '') AS subject, substr(COALESCE(e.body, ''), 1, 1500) AS body,
		       COALESCE(e.recipient, '') AS recipients, COALESCE(e.thread_id, e.id) AS threadId
		FROM emails e JOIN (
			SELECT email_id, sent_at ${args} ORDER BY sent_at DESC, email_id DESC LIMIT 40
		) recent ON e.id = recent.email_id
		ORDER BY recent.sent_at DESC, e.id DESC
	`, userId).toArray();
	return { total, samples: samples.filter(({ recipients, messageId }) => !isPracticeWriting(recipients, messageId)) };
}

const companyKey = (env: Env) => `ai/company/${resolveBrand(env.BRAND).id}.json`;
async function readAiSetting<T>(env: Env, key: string): Promise<T | null> {
	return (await env.BUCKET.get(key))?.json<T>() ?? null;
}
export async function readCompanyNotes(env: Env): Promise<CompanyNotes> {
	const saved = await readAiSetting<CompanyNotes>(env, companyKey(env));
	return companySchema.strip().parse(saved ?? COMPANY_NOTES[resolveBrand(env.BRAND).id]);
}
export async function writeCompanyNotes(env: Env, notes: CompanyNotes) {
	await env.BUCKET.put(companyKey(env), JSON.stringify(notes));
	return notes;
}
const DRAFT_CLOSE = /^(?:best(?: regards)?|kind regards|warm regards|regards|cheers|thanks(?: again)?|thank you|sincerely|many thanks|مع التحية|تحياتي|شكرا|شكراً)[,،.!]*$/iu;

/** Offer a recurring, explicitly separated footer from this mailbox's sent writing. */
export function extractSentSignature(samples: SentWriting[], mailbox = "", minThreads = 2): string {
	const local = mailbox.split("@")[0]?.toLowerCase().split(/[._-]/)[0];
	const seen = new Map<string, { text: string; threads: Set<string> }>();
	for (const { body, threadId, id } of samples) {
		const prose = mailWritingText(body);
		const lines = prose.split("\n").map((line) => line.trim()).filter(Boolean);
		let start = lines.length - 1;
		while (start > 0 && !DRAFT_CLOSE.test(lines[start]!) && lines[start] !== "--") start--;
		const final = lines.at(-1);
		const firstNameOnly = local && local.length > 2 && final?.toLowerCase() === local && prose.endsWith(`\n\n${final}`);
		if (firstNameOnly && start < 1) start = lines.length - 1;
		const nameLine = local && local.length > 2 ? lines.map((line) => line.toLowerCase().split(/\s+/)[0]).lastIndexOf(local) : -1;
		if (start === 0 && nameLine > 0 && lines.length - nameLine <= 5) start = nameLine;
		if (start < 1 || (!firstNameOnly && start >= lines.length - 1) || lines.length - start > 7) continue;
		const footer = lines.slice(start + Number(lines[start] === "--"));
		if (footer.some((line) => line.length > 95) || !footer.some((line) => /\p{L}/u.test(line))) continue;
		const text = footer.join("\n");
		const key = text.toLowerCase();
		const item = seen.get(key) ?? { text, threads: new Set<string>() };
		item.threads.add(threadId || id);
		seen.set(key, item);
	}
	return [...seen.values()].filter((item) => item.threads.size >= minThreads)
		.sort((a, b) => b.threads.size - a.threads.size)[0]?.text ?? "";
}
