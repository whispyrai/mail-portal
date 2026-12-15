export type OwnerBlank = { start: number; end: number; label: string };
export const OWNER_BLANK_ATTRIBUTE = "data-mail-owner-blank";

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

export function ownerBlankMessage(count: number) {
	return count === 1 ? "1 blank left. Fill it or delete it."
		: `${count} blanks left. Fill them or delete them.`;
}
