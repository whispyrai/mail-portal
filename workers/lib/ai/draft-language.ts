export function arabicText(text: string) {
	const letters = text.match(/\p{L}/gu) ?? [];
	return letters.filter((letter) => /\p{Script=Arabic}/u.test(letter)).length * 2 > letters.length;
}

export function firstArabicName(displayName?: string | null) {
	return displayName?.trim().split(/\s+/).find((word) => /^[\p{Script=Arabic}\p{M}]+$/u.test(word) && /\p{L}/u.test(word));
}

export const arabicGreeting = (name?: string) => name ? `أهلاً يا ${name}،` : "أهلاً،";

const SALUTATION = /^(?:(?:hi|hello|dear|hey)\b|(?:أهل[ً]?ا[ً]?|مرحب[ً]?ا[ً]?|السلام عليكم|تحية طيبة|صباح (?:الخير|النور)|مساء (?:الخير|النور))(?=\s|[,،!]|$))/iu;

export function normalizeArabicGreeting(body: string, name?: string) {
	if (!SALUTATION.test(body)) return body;
	const [first = "", ...rest] = body.split("\n");
	const inlineBody = first.replace(/^[^,،!]*[,،!]\s*/u, "").trim();
	const hasInlineBody = inlineBody !== first && /\p{L}/u.test(inlineBody);
	return [arabicGreeting(name), [hasInlineBody ? inlineBody : "", rest.join("\n")].filter(Boolean).join("\n").trim()].filter(Boolean).join("\n\n");
}

export function echoesCorrespondent(draft: string, inbound: string) {
	const tokens = (text: string) => text.normalize("NFKC").replace(/\p{M}/gu, "").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
	const sent = tokens(draft);
	const received = tokens(inbound);
	if (sent.length < 6 || received.length < 6) return false;
	const sequences = new Set(received.slice(5).map((_, i) => received.slice(i, i + 6).join(" ")));
	const covered = new Set<number>();
	for (let i = 0; i + 6 <= sent.length; i++) {
		if (!sequences.has(sent.slice(i, i + 6).join(" "))) continue;
		for (let j = i; j < i + 6; j++) covered.add(j);
	}
	return covered.size >= sent.length * 0.6;
}
