export type OwnerBlank = { start: number; end: number; label: string };
export const OWNER_BLANK_ATTRIBUTE = "data-mail-owner-blank";
export const LEGACY_BLANK_COLOR = "#f8d477";

export function parseOwnerBlanks(value: string) {
	const ownerBlanks: OwnerBlank[] = [];
	let text = "";
	let cursor = 0;
	for (const match of value.matchAll(/\{\{([^{}\[\]<>\r\n]{1,80})\}\}/gu)) {
		const label = match[1]!.trim();
		if (!label) continue;
		text += value.slice(cursor, match.index);
		const start = text.length;
		text += `[${label}]`;
		ownerBlanks.push({ start, end: text.length, label });
		cursor = match.index + match[0].length;
	}
	return { text: text + value.slice(cursor), ownerBlanks };
}

export function ownerBlankCount(html: string) {
	const tail = html.search(/<(?:div|blockquote)\b[^>]*\sdata-mail-(?:forwarded-message|quoted-reply)=["']v1["']/iu);
	if (tail >= 0) html = html.slice(0, tail);
	const slots = html.match(/<span\b[^>]*\sdata-mail-owner-blank=(?:"[^"]+"|'[^']+')[^>]*>/giu);
	const legacy = html.match(/<mark\b[^>]*\sdata-color=["']#f8d477["'][^>]*>\s*\[[^<\]]+\]\s*<\/mark>/giu);
	return (slots?.length ?? 0) + (legacy?.length ?? 0);
}

export function ownerBlankMessage(count: number) {
	return count === 1 ? "1 blank left. Fill it or delete the sentence."
		: `${count} blanks left. Fill them or delete the sentences.`;
}
