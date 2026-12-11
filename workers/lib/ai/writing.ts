import { decodeHtmlEntities } from "../../../shared/html-entities.ts";
import type { Env } from "../../types.ts";
import { resolveBrand } from "../../routes/brand.ts";
import { aiContextAsUntrustedData } from "../ai-input-bounds.ts";
import { COMPANY_NOTES, type CompanyNotes } from "../prompts.ts";
import { modelJson, runTextModel } from "./usage.ts";
import { z } from "zod";

export const companySchema = z.object({
	whatWeDo: z.string().trim().max(800),
	whoWeWriteTo: z.string().trim().max(800),
	neverSay: z.string().trim().max(800),
	rulesForFirstReplies: z.string().trim().max(1200).optional(),
	tone: z.string().trim().max(1200).optional(),
	facts: z.string().trim().max(1200),
}).strict();

export const voiceSchema = z.object({
	greeting: z.string().max(220), length: z.string().max(220),
	formality: z.string().max(220), language: z.string().max(220), phrases: z.string().max(350),
}).strict();
export type VoiceCard = z.infer<typeof voiceSchema>;
export type SentWriting = { messageId?: string; id: string; subject: string; body: string; recipients: string; threadId?: string };
export function isPracticeWriting(recipients?: string | null, messageId?: string | null) {
	return /(?:@|\.)practice\.invalid(?=$|[>\s,;])/i.test(`${recipients ?? ""} ${messageId ?? ""}`);
}
export type SentWritingHistory = { total: number; samples: SentWriting[] };
type VoiceCoverage = { usable: number; threads: number; proseFamilies: number };
export function qualifiesForLearnedVoice({ usable, threads, proseFamilies }: VoiceCoverage) {
	return usable >= 10 && threads >= 5 && proseFamilies >= 2;
}

function writingCoverage(samples: SentWriting[]): VoiceCoverage {
	const families: Set<string>[] = [];
	for (const { body } of samples) {
		const words = body.toLowerCase().replace(/https?:\/\/\S+|[\w.+-]+@[\w.-]+|\p{N}+/gu, " ").match(/\p{L}+/gu) ?? [];
		const terms = new Set(words.slice(0, -2).map((_, i) => words.slice(i, i + 3).join(" ")));
		if (!families.some((known) => [...terms].filter((term) => known.has(term)).length >= 0.72 * Math.max(1, Math.min(known.size, terms.size)))) {
			families.push(terms);
		}
	}
	return { usable: samples.length, threads: new Set(samples.map((m) => m.threadId || m.id)).size, proseFamilies: families.length };
}
function parseLearnedVoice(raw: unknown) {
	const strings = z.record(z.union([z.string(), z.array(z.string())])).parse(modelJson(raw));
	const compact = (key: string, limit: number) => {
		const value = strings[key];
		return (Array.isArray(value) ? value.join(", ") : value ?? "").slice(0, limit);
	};
	return voiceSchema.parse({
		greeting: compact("greeting", 220),
		length: compact("length", 220), formality: compact("formality", 220),
		language: compact("language", 220), phrases: compact("phrases", 350),
	});
}

function observedLanguages(value: string, samples: SentWriting[]) {
	const names = value.match(/\b(?:Arabic|English|French|Spanish|German|Italian|Portuguese|Turkish|Russian|Hindi|Urdu|Chinese|Mandarin|Japanese|Korean)\b/gi);
	if (names?.length) return [...new Set(names.map((name) => name[0]!.toUpperCase() + name.slice(1).toLowerCase()))].join(", ");
	const languages = new Set<string>();
	for (const { body } of samples) {
		const letters = body.match(/\p{L}/gu) ?? [];
		if (letters.filter((letter) => /\p{Script=Arabic}/u.test(letter)).length * 2 > letters.length) languages.add("Arabic");
		else if ((body.match(/\b(?:and|the|you|our|from|is|will|thanks|please|would|we)\b/gi)?.length ?? 0) >= 2) languages.add("English");
	}
	return [...languages].join(", ");
}

type StoredVoice = { atSendCount: number; card: VoiceCard; edited: boolean; qualified?: true; realWriting?: true };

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
const voiceKey = (mailbox: string, user: string) => `ai/voices/${mailbox}/${encodeURIComponent(user)}.json`;
const correctionKey = (mailbox: string, conversationId?: string) =>
	`ai/brief-correction/${mailbox}${conversationId ? "/" + encodeURIComponent(conversationId) : ""}.json`;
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
export async function writeVoiceCard(env: Env, mailbox: string, user: string, atSendCount: number, card: VoiceCard) {
	await env.BUCKET.put(voiceKey(mailbox, user), JSON.stringify({ atSendCount, card, edited: true }));
	return card;
}
export const briefEditsSchema = z.object({
	about: z.string().trim().min(1).max(400).optional(),
	owedByUs: z.string().trim().max(400).optional(),
	owedByThem: z.string().trim().max(400).optional(),
	next: z.string().trim().max(400).optional(),
}).strict();
type BriefEdits = z.infer<typeof briefEditsSchema>;
type BriefCorrection = { edits: BriefEdits | null; previous?: BriefEdits | null; through: string | null };
export async function readBriefCorrection(env: Env, mailbox: string, conversationId: string): Promise<BriefCorrection | null> {
	const saved = await readAiSetting<BriefCorrection | { text: string; through: string | null } | string>(env, correctionKey(mailbox, conversationId));
	if (typeof saved === "string") return { edits: { about: saved }, through: null };
	return saved && "text" in saved ? { edits: { about: saved.text }, through: saved.through } : saved;
}
export async function writeBriefCorrection(env: Env, mailbox: string, conversationId: string, correction: BriefCorrection) {
	await env.BUCKET.put(correctionKey(mailbox, conversationId), JSON.stringify(correction));
}

export async function learnVoice(
	env: Env, mailboxId: string, actorUserId: string, history: SentWritingHistory,
	coverage?: VoiceCoverage, defer?: (learning: Promise<unknown>) => void,
): Promise<{ card: VoiceCard; edited: boolean; source: "settings" | "sent"; examples: SentWriting[] }> {
	const key = voiceKey(mailboxId, actorUserId);
	const stored = await env.BUCKET.get(key);
	const prior = await stored?.json<StoredVoice>();
	const realSamples = history.samples.filter(({ recipients, messageId }) => !isPracticeWriting(recipients, messageId));
	const samples = realSamples.map((mail) => ({ ...mail, body: mailWritingText(mail.body) }))
		.filter(({ body }) => body.length >= 30 && (body.match(/\p{L}{2,}/gu)?.length ?? 0) >= 5);
	const eligible = qualifiesForLearnedVoice(coverage && realSamples.length === history.samples.length ? coverage : writingCoverage(samples));
	const fromSettings = {
		card: {
			greeting: "", length: "", formality: "", language: "", phrases: "",
			...(prior?.edited ? voiceSchema.strip().parse(prior.card) : {}),
		},
		edited: prior?.edited === true, source: "settings" as const, examples: [],
	};
	if (prior?.edited || !eligible || !env.AI) return fromSettings;
	const learned = (entry: StoredVoice | null) => {
		if (!entry?.qualified || !entry.realWriting || entry.edited) return fromSettings;
		const card = voiceSchema.strip().parse(entry.card);
		return { card: { ...card, language: observedLanguages(card.language, samples) }, edited: false, source: "sent" as const, examples: samples };
	};
	if (prior?.realWriting && prior.qualified && history.total < prior.atSendCount + 25) return learned(prior);
	if (defer) {
		defer(learnVoice(env, mailboxId, actorUserId, history, coverage));
		return prior?.realWriting && prior.qualified ? learned(prior) : { ...fromSettings, source: "sent", examples: samples };
	}
	const sample = samples.map(({ body }) => body.length > 460 ? `${body.slice(0, 325)}\n[…]\n${body.slice(-125)}` : body);
	const card = await runTextModel(env, { feature: "writing_voice", mailboxId, actorUserId }, {
		maxTokens: 330,
		cacheVersion: ["real-writing-v4", history.total, samples.map((mail) => mail.id)],
		messages: [
			{ role: "system", content: "Describe the writer's observable style. Use the sample as style evidence. Return a compact JSON object with strings greeting, length, formality, language, phrases. Use language names such as English or Arabic in language. Describe their form of address, including first-name-only greetings, or use an empty greeting field for a writer who starts with the point. Describe punctuation, casing, rhythm and list use. Turn any example with names, signatures, factual details or commitments into a general description of the same habit." },
			aiContextAsUntrustedData(JSON.stringify(sample), { label: "STYLE", maxChars: 19000 }),
		],
		decode: parseLearnedVoice,
	});
	const next = { atSendCount: history.total, card, edited: false, qualified: true, realWriting: true } as const;
	const written = await env.BUCKET.put(key, JSON.stringify(next), { onlyIf: stored?.etag
		? { etagMatches: stored.etag } : { etagDoesNotMatch: "*" } });
	if (written !== null) return learned(next);
	const current = await readAiSetting<StoredVoice>(env, key);
	return current?.edited ? { ...fromSettings, card: voiceSchema.strip().parse(current.card), edited: true } : learned(current);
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
