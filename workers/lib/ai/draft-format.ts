import { arabicText } from "./draft-language.ts";
import { extractSentSignature, type SentWriting } from "./writing.ts";

const GREETING = /^(Hi|Hello|Dear|Hey|[أا]هل(?:اً|ًا|ا)|مرحب(?:اً|ًا|ا)|السلام عليكم|(?:يا )?[أا]ستاذ(?:ة)?|صباح (?:الخير|النور)|مساء (?:الخير|النور))(?=[\s،,!]|$)/iu;

const ROLE_NAME = /(?:^|[^\p{L}])(?:team|support|helpdesk|sales|billing|accounts|operations|marketing|office|admin|contact|info|hello|notifications?|onboarding|customer service|inc|llc|ltd|company|network|summit|app|startups|labs|builders|router|فريق|شركة|مؤسسة|الدعم|المبيعات|خدمة العملاء|الحسابات|الإدارة)(?=$|[^\p{L}])/iu;
const ROLE_ADDRESS = /^(?:info|contact|hello|hi|team|support|help|sales|billing|office|admin|accounts|marketing|service|enquiries|notifications?|vendor[._-]?onboarding|no[._-]?reply)(?:[._+\-]|$)/iu;
const nameKey = (name: string) => name.toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, "");

export function firstContactName(address: string, display?: string) {
	const [local = "", domain = ""] = address.split("@");
	const visible = display?.trim().replace(/^"(.*)"$/u, "$1") ?? "";
	const [name = "", affiliation] = visible.split(/\s+(?:at|from|by|@|[–—|])\s+/iu, 2);
	const key = nameKey(name);
	if (!key || !/^[\p{L}\p{M}.'’ -]+$/u.test(name) || ROLE_NAME.test(name) ||
		domain.split(".").slice(0, -1).some((part) => nameKey(part) === key)) return undefined;
	const first = name.split(/\s+/u)[0];
	if (name !== first || affiliation || (!ROLE_ADDRESS.test(local) && key === nameKey(local.split(/[.+_-]/u)[0] ?? "")) || /^(?:\p{Lu}[\p{Ll}\p{M}]+|\p{Script=Arabic}[\p{Script=Arabic}\p{M}]+)$/u.test(name)) {
		return first;
	}
	return undefined;
}

export function replyGreeting(examples: SentWriting[], arabic: boolean, configured?: string) {
	const votes = new Map<string, { word: string; count: number }>();
	const threads = new Set<string>();
	for (const { body, id, threadId } of examples) {
		const word = GREETING.exec(body.trim())?.[0];
		if (!word || arabicText(word) !== arabic || threads.has(threadId ?? id)) continue;
		threads.add(threadId ?? id);
		const key = word.toLowerCase();
		const entry = votes.get(key) ?? { word, count: 0 };
		entry.count++;
		votes.set(key, entry);
	}
	return [...votes.values()].sort((a, b) => b.count - a.count)[0]?.word ??
		(configured && arabicText(configured) === arabic ? configured : undefined);
}

const ARABIC_CLOSING = /^(?:مع (?:أطيب|اطيب|خالص|فائق) (?:التحيات|التحية|التقدير|الاحترام)|مع التحية|أطيب التحيات|تحياتي(?: لكم)?|شكر[اًًا]+|جزاكم الله خيراً)[،,.!]*$/u;
const ARABIC_NAME = /^[\p{Script=Arabic}\p{M}]+(?: +[\p{Script=Arabic}\p{M}]+){0,4}$/u;

function arabicFooter(body: string) {
	const lines = body.trim().split(/\n+/).map((line) => line.trim()).reverse();
	const close = lines.findIndex((line) => ARABIC_CLOSING.test(line));
	const name = close > 0 ? lines[close - 1] : undefined;
	return name && ARABIC_NAME.test(name) ? { name, closing: lines[close]! } : undefined;
}

export function arabicSignedName(body: string) {
	return arabicFooter(body)?.name;
}

export function arabicSentSignOff(examples: SentWriting[], ownName?: string) {
	for (const { body } of examples) {
		const footer = arabicFooter(body);
		if (footer) return `${footer.closing}\n${footer.name}`;
		if (ownName && body.trim().endsWith(`\n\n${ownName}`)) return ownName;
	}
	return "";
}

export function shortSentSignOff(examples: SentWriting[], mailboxId: string, recentReplies: string[] = []) {
	const firstName = mailboxId.split("@")[0]?.split(/[._-]/u)[0];
	if (firstName && firstName.length > 2) {
		const lastLine = (body: string) => body.trim().split("\n").at(-1)?.trim();
		const sameName = (line: string | undefined) => line?.toLowerCase() === firstName;
		const recent = recentReplies.map(lastLine).find(sameName);
		if (recent) return recent;
		const samples = new Map(examples.map(({ body, id, threadId }) => [threadId ?? id, lastLine(body)]));
		const names = [...samples.values()].filter(sameName);
		if (names.length >= 2 && names[0]) return names[0];
	}
	const signature = extractSentSignature(examples, mailboxId);
	return signature && signature.split("\n").length <= 2 && signature.length <= 60 ? signature : "";
}

export function plainDraftText(text: string) {
	return text.replace(/^\s*```[^\n]*\n([\s\S]*?)\n```\s*$/u, "$1")
		.replace(/!?\[([^\]\n]+)\]\(([^)\n]+)\)/gu, (_match, label, url) => label === url ? label : `${label} (${url})`)
		.replace(/^\s{0,3}(?:#{1,6}[ \t]+|>[ \t]+|[-*+][ \t]+)/gmu, "")
		.replace(/(\*\*\*|\*\*|__|~~|`)(\S(?:[^\n]*?\S)?)\1/gu, "$2")
		.replace(/(?<![\p{L}\p{N}])([*_])(\S(?:[^\n]*?\S)?)\1(?![\p{L}\p{N}])/gu, "$2")
		.replace(/\*\*|`/gu, "").trim();
}

export function stripDraftGreeting(text: string) {
	return GREETING.test(text) ? text.replace(/^[^\n]*?(?:[,،!](?=\s|$)|(?=\n|$))\s*/u, "") : text;
}

export function shortenBlankLabels(text: string) {
	return text.replace(/\{\{([^{}\[\]<>\r\n]{81,300})\}\}/gu, (_match, label: string) => {
		const prefix = label.trim().slice(0, 80);
		return `{{${prefix.slice(0, prefix.lastIndexOf(" ") > 20 ? prefix.lastIndexOf(" ") : 80)}}}`;
	});
}

// Claims about current stock and specific software behavior require evidence at the same level of detail.
const PRODUCT_CLAIMS = [
	{
		assertion: /\b(?:we (?:currently )?have|there (?:are|is))\s+(?:[^.!?]{0,100}\b)?(?:units?|apartments?|villas?)\b[^.!?]{0,100}\b(?:available|ready|near|in)\b/iu,
		evidence: /\b(?:units?|apartments?|villas?)\b[^.!?]{0,100}\b(?:currently available|ready (?:for|to) move|in stock)\b/iu,
		blank: "current availability", arabic: "الوحدات المتاحة حالياً",
	},
	{
		assertion: /\b(?:automatically (?:merges?|attaches?|links?|deduplicates?)|(?:same|original) (?:owner|lead) (?:stays|remains|keeps)|(?:keeps?|stays? (?:under|with)) the same owner|(?:won’t|won't|doesn’t|doesn't) (?:create|duplicate) (?:a |another )?(?:new |second |duplicate )?(?:lead|record))\b/iu,
		evidence: /\b(?:duplicate (?:contacts?|leads?|records?)|deduplicat\w*|merg\w* (?:the |an? )?(?:lead|contact|record)|same owner)\b/iu,
		blank: "how duplicate leads are handled", arabic: "طريقة التعامل مع العملاء المكررين",
	},
	{
		assertion: /\b(?:start|activate|open|try|offer|provide|set up)\b[^.!?]{0,70}\b(?:free|monthly|\d+-day) trial\b/iu,
		evidence: /\b(?:free|monthly|\d+-day) trial\b/iu,
		blank: "trial availability", arabic: "إمكانية تجربة النظام",
	},
];

export function groundDraftClaims(body: string, sources: string, arabic = false) {
	return body.replace(/(^|(?<=[.!?])\s+|\n)([^\n.!?]+)([.!?](?=\s|$)|(?=\n|$))/gu, (whole, prefix: string, sentence: string, punctuation: string) => {
		if (sentence.includes("{{")) return whole;
		const unmet = PRODUCT_CLAIMS.find(({ assertion, evidence }) => assertion.test(sentence) && !evidence.test(sources));
		return unmet ? `${prefix}{{${arabic ? unmet.arabic : unmet.blank}}}${punctuation}` : whole;
	});
}
