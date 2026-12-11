const FIELD = /\{\{\s*([\w.-]+)\s*\}\}/g;
// The field's paragraph and the blank one after it, which the composer writes as an empty paragraph.
const FIELD_PARAGRAPH = /<p\b[^>]*>\s*\{\{\s*([\w.-]+)\s*\}\}\s*<\/p>(?:<p\b[^>]*>\s*(?:<br\s*\/?>)?\s*<\/p>)?/g;
const FIELD_LINE = /^[ \t]*\{\{\s*([\w.-]+)\s*\}\}[ \t]*(?:\r?\n){0,2}/gm;

/**
 * One recipient's copy of a bulk message: each {{field}} takes that recipient's value. A paragraph (or, in plain
 * text, a line) that holds nothing but a field drops out when the field is empty, so a recipient without a personal
 * first line reads the message without a gap. HTML callers pass their escaper; values are escaped, the template is not.
 */
export function renderBulkTemplate(
	template: string,
	recipient: Readonly<Record<string, string>>,
	escape?: (value: string) => string,
): string {
	const empty = (key: string) => !(recipient[key] ?? "").trim();
	return template
		.replace(escape ? FIELD_PARAGRAPH : FIELD_LINE, (whole, key: string) => (empty(key) ? "" : whole))
		.replace(FIELD, (_full, key: string) => {
			const value = recipient[key] ?? "";
			return escape ? escape(value) : value;
		});
}
