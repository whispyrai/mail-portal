import { mailWritingText } from "./writing.ts";
import { stripDraftGreeting } from "./draft-format.ts";
import type { DraftLanguage } from "./draft-language.ts";

const FILLER = new Set("about a an and are as at be can could do for from have i if in is it let me of on or please so that the this to us we what which with would you your لو ممكن هل في من على اللي ان او و يا انا احنا لك لي مع ده دي".split(" "));

export function mailTokens(text: string) {
	return (text.normalize("NFKC").toLowerCase().replace(/\p{M}|ـ/gu, "")
		.replace(/[أإآٱ]/gu, "ا").replace(/ى/gu, "ي").match(/[\p{L}\p{N}]+/gu) ?? [])
		.filter((token) => !FILLER.has(token));
}

const sentences = (text: string) => text.split(/(?<=[.!?؟])\s*|\n+/u).map((part) => part.trim()).filter(Boolean);
const ASK = /[?؟]|^(?:please|let me know|can you|could you|would you|if you can)\b|^(?:ممكن|هل|تقدر|تقدري|لو تقدر|لو تقدري)\s/iu;
const CLAUSE = /[,،;؛]|\s+(?:عشان|علشان|حتى|so that|in order to)\s+/iu;
const BUDGET = /\bbudget\b|\b(?:price|cost|spend(?:ing)?) range\b|(?:^|[\s\[])(?:ال)?(?:ميزانية|ميزانيتك|رينج)(?=[\s\]،.!؟?]|$)/iu;
const ASK_AMOUNT = /\b(?:what(?:'s| is)|how much|tell (?:me|us)|share|confirm|know)\b|(?:تقولي|تقولنا|تشارك|نعرف|اعرف|تحدد|تبلغنا|تبعتلنا|تقدر لنا|تقرب لنا|محتاجين|إيه|ايه|كام)/iu;
const terms = (text: string) => new Set(mailTokens(text));

export function asksForBudget(text: string) {
	return sentences(text).some((sentence) => BUDGET.test(sentence) && ASK_AMOUNT.test(sentence));
}

export function repeatsEarlierAsk(draft: string, sent: string) {
	if (asksForBudget(sent)) {
		const anotherChannel = /\bWhatsApp\b|واتساب/iu;
		return !BUDGET.test(draft) || (asksForBudget(draft) && !(anotherChannel.test(draft) && !anotherChannel.test(sent)));
	}
	const earlier = sentences(stripDraftGreeting(mailWritingText(sent)));
	const asks = earlier.filter((part) => ASK.test(part));
	const comparisons = (asks.length ? asks : earlier).map((part) => [terms(part), terms(part.split(CLAUSE)[0]!)] as const);
	return sentences(stripDraftGreeting(draft)).some((part) => {
		const full = terms(part);
		const opening = terms(part.split(CLAUSE)[0]!);
		return comparisons.some(([whole, priorOpening]) => {
			const shared = [...full].filter((word) => whole.has(word)).length;
			if (shared >= Math.min(3, whole.size) && shared >= 2 &&
				shared >= 0.6 * Math.min(whole.size, full.size) &&
				(shared >= 0.6 * Math.max(whole.size, full.size) || ASK.test(part))) return true;
			const clauseShared = [...opening].filter((word) => priorOpening.has(word)).length;
			return clauseShared >= Math.min(3, priorOpening.size, opening.size) && clauseShared >= 2 &&
				clauseShared >= (ASK.test(part) ? 0.55 : 0.6) * Math.max(priorOpening.size, opening.size);
		});
	});
}

export function budgetFollowUpByWhatsApp(sent: string, facts: string, language: DraftLanguage) {
	if (language !== "Arabic" || !asksForBudget(sent)) return undefined;
	const whatsapp = /(?:WhatsApp|واتساب)\s+(?:(?:at|على)\s+)?(\+[0-9][0-9 ()-]{6,}[0-9])/iu.exec(facts)?.[1];
	return whatsapp ? `بخصوص ميزانية الشقة، لو أسهل لك تبعتلنا رقم تقريبي على واتساب، ده رقمنا ${whatsapp}.` : undefined;
}

const DAY = 86_400_000;

export function mailTimeReference(date: string | undefined, now: number, language: DraftLanguage, ours: boolean) {
	const sent = Date.parse(date ?? "");
	if (!Number.isFinite(sent)) return undefined;
	const locale = language === "Arabic" ? "ar-EG-u-nu-latn" : "en-US";
	const day = new Intl.DateTimeFormat(locale, {
		day: "numeric", month: "long", timeZone: "UTC",
		...(new Date(sent).getUTCFullYear() === new Date(now).getUTCFullYear() ? {} : { year: "numeric" }),
	}).format(sent);
	const days = Math.max(0, Math.floor((now - sent) / DAY));
	const [amount, unit] = days >= 365 ? [Math.round(days / 365), "year"] as const
		: days >= 30 ? [Math.round(days / 30), "month"] as const
			: days >= 7 ? [Math.floor(days / 7), "week"] as const : [days, "day"] as const;
	const relative = new Intl.RelativeTimeFormat(locale, { numeric: "auto" }).format(-amount, unit);
	const email = language === "Arabic" ? `${ours ? "رسالتنا" : "رسالتك"} يوم ${day}`
		: `${ours ? "our email" : "your email"} from ${day}`;
	return { email, relative };
}

export function correctNudgeTiming(text: string, reference: ReturnType<typeof mailTimeReference>, language: DraftLanguage) {
	if (!reference) return text;
	if (language === "Arabic") {
		return text.replace(/(?:الأسبوع اللي فات|الشهر اللي فات|امبارح|الأسبوع الماضي|الشهر الماضي|أمس|منذ?\s+[\p{L}\p{N}]+\s+(?:أيام|أسابيع|أشهر|شهور|سنوات))/gu, reference.relative);
	}
	if (language !== "English") return text;
	return text
		.replace(/\b(?:(?:our|my|the)\s+)?(?:last (?:week|month|year)|yesterday)[’']s (?:e-?mail|message|note)\b/giu, reference.email)
		.replace(/\b(?:last (?:week|month|year)|yesterday|(?:a few|several|\d+|one|two|three|four|five|six|seven|eight|nine|ten) (?:days?|weeks?|months?|years?) ago)\b/giu, reference.relative);
}
