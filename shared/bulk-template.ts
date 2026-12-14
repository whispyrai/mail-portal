const FIELD = /\{\{\s*([\w.-]+)\s*\}\}/g;
// The field's paragraph and the blank one after it, which the composer writes as an empty paragraph.
const FIELD_PARAGRAPH = /<p\b[^>]*>\s*(?:<span\b[^>]*>)?\s*\{\{\s*([\w.-]+)\s*\}\}\s*(?:<\/span>)?\s*<\/p>(?:<p\b[^>]*>\s*(?:<br\s*\/?>)?\s*<\/p>)?/g;

/**
 * A merge field is a typed node in the message, never words the code looks for: in HTML a span carrying the key the
 * template fills (`{{key}}` inside, which is also what its plain text reads) and the label the writer sees on its chip.
 */
export const MERGE_FIELD_ATTRIBUTE = "data-mail-field";
export const MERGE_FIELD_LABEL_ATTRIBUTE = "data-mail-field-label";
export const FIRST_LINE_KEY = "first_line";
/** A field as one piece of HTML: nothing inside it is words the direction pass may split. */
export const MERGE_FIELD_HTML = new RegExp(`<span\\b[^>]*\\s${MERGE_FIELD_ATTRIBUTE}=[^>]*>[^<]*<\\/span>`, "giu");

/** A template's own words, without its fields: what sets its direction, as each copy is filled with another person's values. */
export const withoutFields = (template: string) => template.replace(FIELD, "");

/** Whether a template has a field: then its words differ per recipient and it needs its own words to be shown by. */
export const hasFields = (template: string) => new RegExp(FIELD.source).test(template);

/**
 * A template shown as words a person reads ("Quick idea for [Company]"): each field by its label in brackets, the way a
 * draft names a blank, for the subject listed with the Sent row and the campaign. A field the list does not name says
 * what it is, never its key.
 */
export function labelledTemplate(template: string, fields: readonly { key: string; label: string }[]): string {
	return template.replace(FIELD, (_whole, key: string) => `[${fields.find((candidate) => candidate.key === key)?.label ?? "Recipient detail"}]`);
}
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
	// A copy carries the person's value as their words, not the composer's field markup around it.
	return (escape ? template.replace(MERGE_FIELD_HTML, (span) => span.replace(/<[^>]*>/gu, "")) : template)
		.replace(escape ? FIELD_PARAGRAPH : FIELD_LINE, (whole, key: string) => (empty(key) ? "" : whole))
		.replace(FIELD, (_full, key: string) => {
			const value = recipient[key] ?? "";
			return escape ? escape(value) : value;
		});
}
