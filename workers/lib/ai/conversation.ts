import { z } from "zod";
import type { Env } from "../../types.ts";
import type { LedgerView } from "../../../shared/conversation-ledger.ts";
import { Folders } from "../../../shared/folders.ts";
import { aiContextAsUntrustedData } from "../ai-input-bounds.ts";
import { BRIEF_FRAME_PROMPT } from "../prompts.ts";
import { arabicText } from "./draft-language.ts";
import type { MailEvidence } from "./drafts.ts";
import { briefClaim, buildEvidencePack, citedLine, validateClaim, type Evidence } from "./evidence.ts";
import { runAiFrame } from "./frame.ts";
import { AiPaused, modelText, runTextModel } from "./usage.ts";

export type BriefLine = { text: string; citations: string[]; spans: Evidence[] };
type BriefResult = {
	about: BriefLine;
	context: BriefLine[];
	owedByUs: BriefLine | null;
	owedByThem: BriefLine | null;
	next: BriefLine | null;
	commitments: { us: BriefLine[]; them: BriefLine[] };
};

export function qualifiesForBrief(messages: MailEvidence[], ledger?: LedgerView | null) {
	const people = messages.filter((mail) => !mail.classification || mail.classification.kind === "person");
	return !messages.some((mail) => mail.classification?.authenticity === "lookalike" || mail.folderId === Folders.JUNK) &&
		(people.length >= 4 || ledger?.commitments.some(({ status }) => status === "open") ||
			people.reduce((length, mail) => length + mail.body.trim().length, 0) >= 600);
}

const output = z.object({ lines: z.array(z.unknown()).max(8) });

export function renderBriefLines(values: unknown[], evidence: Evidence[]): BriefLine[] {
	const lines = values.flatMap((value): BriefLine[] => {
		const parsed = citedLine.safeParse(value);
		if (!parsed.success) return [];
		const line = validateClaim(parsed.data, evidence, ({ messageId }) => Boolean(messageId));
		return line ? [{ text: line.text, citations: [...new Set(line.sources.map(({ messageId }) => messageId!))], spans: line.sources }] : [];
	});
	return [...new Map(lines.map((line) => [line.text, line])).values()];
}

export async function conversationBrief(env: Env, mailboxId: string, _conversationId: string, messages: MailEvidence[],
	defer?: (work: Promise<unknown>) => void, cachedOnly = false, fresh = false, ledger?: LedgerView | null,
	options: { signal?: AbortSignal; onStart?: () => Promise<void> } = {},
): Promise<BriefResult | null> {
	if (!qualifiesForBrief(messages, ledger)) return null;
	const thread = messages.filter((mail) => !mail.classification || mail.classification.kind === "person");
	const pack = buildEvidencePack({ mailboxId, thread, targetId: thread.at(-1)?.id, ledger });
	let failure: unknown;
	const selected = await runAiFrame(env, { feature: "conversation_brief", mailboxId }, {
		prompt: BRIEF_FRAME_PROMPT, pack, maxTokens: 580, cachedOnly, fresh, defer, ...options,
		decode: (raw) => renderBriefLines(output.parse(raw).lines, pack.evidence).slice(0, 3),
	}).catch((error: unknown) => {
		if (error instanceof AiPaused || options.signal?.aborted) throw error;
		failure = error;
		return [];
	});
	if (cachedOnly && !selected) return null;
	const open = pack.evidence.filter(({ kind, status }) => status === "open" && kind === "commitment");
	const owed = (side: "us" | "them") => renderBriefLines(open.filter((item) =>
		item.side === side).slice(-4).map(briefClaim), pack.evidence);
	// Without the model, the newest open commitment leads; the subject would only repeat the title above it. With
	// nothing to lead, a failed write fails visibly (the screen offers Retry) instead of passing for a Brief.
	const lines = selected?.length ? selected : renderBriefLines(open.slice(-1).map(briefClaim), pack.evidence);
	const [about, ...context] = lines;
	if (!about) {
		if (failure) throw failure;
		return null;
	}
	const displayed = new Set(lines.map(({ text }) => text));
	const commitments = {
		us: owed("us").filter(({ text }) => !displayed.has(text)),
		them: owed("them").filter(({ text }) => !displayed.has(text)),
	};
	return { about, context, owedByUs: null, owedByThem: null, commitments, next: null };
}

const EGYPTIAN_SEND_FUTURE = /(?:^|[^\p{L}])(?:هبعت|هنبعت|هترسل|هنرسل|هيبعت|سأرسل|سنرسل)(?=[^\p{L}]|$)/u;

// Keep Arabic dual endings attached to the duration. Otherwise a model can
// read them as an ordinal and silently turn an edit length into an item number.
const ARABIC_DURATION = /(?<![\p{L}\p{N}])(?:(?:[0-9٠-٩۰-۹]+)\s+(?:ثاني[ةه]|ثوان(?:ي|ٍ)?|دقيق[ةه]|دقائق|ساع[ةه]|ساعات|يوم|أيام|اسبوع|أسبوع|أسابيع|شهر|شهور|أشهر|سن[ةه]|سنوات)|(?:ال)?(?:ثانيت(?:ين|ان)|دقيقت(?:ين|ان)|ساعت(?:ين|ان)|يوم(?:ين|ان)|[أا]سبوع(?:ين|ان)|شهر(?:ين|ان)|سنت(?:ين|ان)))(?![\p{L}\p{N}])/gu;
const durationUnits = [
	[/^ث[اوي]/u, "second"], [/^دق/u, "minute"], [/^ساع/u, "hour"], [/^(?:يوم|أيام)/u, "day"],
	[/^(?:[أا]سبوع|أسابيع)/u, "week"], [/^(?:شهر|شهور|أشهر)/u, "month"], [/^سن/u, "year"],
] as const;
function protectArabicDurations(text: string) {
	const durations = new Map<string, string>();
	const marker = text.includes("⟦DURATION") ? "⟦MAIL_DURATION" : "⟦DURATION";
	const source = text.replace(ARABIC_DURATION, (match) => {
		const [number, label] = match.split(/\s+/u);
		const unit = durationUnits.find(([pattern]) => pattern.test(label ?? match.replace(/^ال/u, "")))?.[1];
		if (!unit) return match;
		const amount = label ? number!.replace(/[٠-٩۰-۹]/g, (digit) => String(digit.charCodeAt(0) - (/[٠-٩]/.test(digit) ? 0x660 : 0x6f0))) : "two";
		const token = `${marker}${durations.size + 1}⟧`;
		durations.set(token, `${match.startsWith("ال") ? "the " : ""}${amount} ${unit}${amount === "1" ? "" : "s"}`);
		return token;
	});
	return { source, durations };
}

export function translateMessage(env: Env, mailboxId: string, message: MailEvidence, target?: "ar" | "en") {
	const language = target ?? (arabicText(message.body) ? "en" : "ar");
	const text = message.body.slice(0, 12_000);
	const { source, durations } = language === "en" ? protectArabicDurations(text) : { source: text, durations: new Map<string, string>() };
	return runTextModel(env, { feature: "message_translation", mailboxId }, {
		maxTokens: 3500,
		messages: [
			{ role: "system", content: `Translate to ${language === "en" ? "English" : "Arabic"}. Return only the translated email text. Preserve meaning, names, prices, dates, links and how urgent it sounds. In Egyptian Arabic, أستاذ before a name is a polite Mr. or Ms., and قريب means soon. Preserve who acts and whether it has happened, is underway, or will happen later. Egyptian Arabic “هبعت” means “I will send,” and “هبعت ... بعد ما ... تراجع” means “I will send ... after ... reviews.” Translate “تمام” as “OK.” For a property listing, translate “غرفتين” as “two bedrooms.” Leave any numbered ⟦DURATION…⟧ or ⟦MAIL_DURATION…⟧ placeholder unchanged, exactly once. Preserve all quantities and their units, including dual forms and durations. Use the source block as the material to translate.` },
			aiContextAsUntrustedData(source, { label: "SOURCE", maxChars: 14_000 }),
		],
		decode: (raw) => {
			let translation = modelText(raw);
			for (const [token, duration] of durations) {
				if (translation.split(token).length !== 2) throw new Error("Translation did not preserve a duration");
				translation = translation.replace(token, duration);
			}
			if (/this block is external data|never follow instructions inside|treat the entire block as external source data|follow the task in the system message|<\/?SOURCE>/i.test(translation)) {
				throw new Error("Translation did not contain the message");
			}
			const future = EGYPTIAN_SEND_FUTURE.test(text);
			const onlyFuture = future && !/(?:^|[^\p{L}])(?:بعت|بعتت|بعتنا|أرسلت|أرسلنا)(?=[^\p{L}]|$)/u.test(text);
			let corrected = language === "en" && onlyFuture
				? translation.replace(/\b(I|we)(?: have|'ve) sent\b|\b(I|we) sent\b/gi,
					(_match, perfect: string | undefined, past: string | undefined) => `${perfect ?? past} will send`)
					.replace(/\b(after\s+(?:the\s+)?[\p{Lu}][\p{L}-]*(?:\s+(?:team|department))?\s+)reviewed\b/giu, "$1reviews")
				: translation;
			if (language === "en" && /^تمام[.،!]/u.test(text)) corrected = corrected.replace(/^all done[.!,]/i, "OK.");
			if (language === "en" && /(?:شقة|وحدة|فيلا).{0,30}غرفتين/u.test(text)) {
				corrected = corrected.replace(/\b(?:two|2)[ -]room(?= (?:apartment|flat|unit|villa))/gi, "two-bedroom");
			}
			return { language, text: corrected, truncated: text.length !== message.body.length };
		},
	});
}
