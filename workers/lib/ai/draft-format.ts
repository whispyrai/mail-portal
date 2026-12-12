import { arabicText } from "./draft-language.ts";
import { extractSentSignature, type SentWriting } from "./writing.ts";

const GREETING = /^(Hi|Hello|Dear|Hey|أهلاً|أهلا|مرحباً|مرحبا|السلام عليكم)(?=[\s،,!]|$)/iu;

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
		blank: "current availability",
	},
	{
		assertion: /\b(?:automatically (?:merges?|attaches?|links?|deduplicates?)|(?:same|original) (?:owner|lead) (?:stays|remains|keeps)|(?:keeps?|stays? (?:under|with)) the same owner|(?:won’t|won't|doesn’t|doesn't) (?:create|duplicate) (?:a |another )?(?:new |second |duplicate )?(?:lead|record))\b/iu,
		evidence: /\b(?:duplicate (?:contacts?|leads?|records?)|deduplicat\w*|merg\w* (?:the |an? )?(?:lead|contact|record)|same owner)\b/iu,
		blank: "how duplicate leads are handled",
	},
	{
		assertion: /\b(?:start|activate|open|try|offer|provide|set up)\b[^.!?]{0,70}\b(?:free|monthly|\d+-day) trial\b/iu,
		evidence: /\b(?:free|monthly|\d+-day) trial\b/iu,
		blank: "trial availability",
	},
];

export function groundDraftClaims(body: string, sources: string) {
	return body.replace(/(^|(?<=[.!?])\s+|\n)([^\n.!?]+)([.!?](?=\s|$)|(?=\n|$))/gu, (whole, prefix: string, sentence: string, punctuation: string) => {
		if (sentence.includes("{{")) return whole;
		const unmet = PRODUCT_CLAIMS.find(({ assertion, evidence }) => assertion.test(sentence) && !evidence.test(sources));
		return unmet ? `${prefix}{{${unmet.blank}}}${punctuation}` : whole;
	});
}
