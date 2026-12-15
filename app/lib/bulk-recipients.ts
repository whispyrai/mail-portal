import { FIRST_LINE_KEY, MERGE_FIELD_ATTRIBUTE, MERGE_FIELD_LABEL_ATTRIBUTE, renderBulkTemplate } from "../../shared/bulk-template.ts";
import { isValidRecipientAddress, parseRecipientText } from "../../shared/recipient-addresses.ts";
import { escapeHtml } from "./html-text.ts";

function csvReader() {
	let headers: string[] | undefined;
	const entries: { values: string[]; line: number }[] = [];
	let nextLine = 1;
	let row: string[] = [];
	let field = "";
	let state: "plain" | "quoted" | "closed" = "plain";
	let afterCR = false;
	let first = true;
	const nextField = () => { row.push(field.trim()); field = ""; state = "plain"; };
	function nextRow() {
		nextField();
		if (!headers) {
			if (!row.length || row.length > 50 || row.some((name) => !name || name.length > 64)) throw new Error("Add up to 50 named columns to your CSV.");
			if (new Set(row).size !== row.length) throw new Error("Give each CSV column a different name.");
			headers = row;
		} else if (row.some(Boolean)) entries.push({ values: row, line: nextLine });
		nextLine++;
		row = [];
	}
	return {
		write(text: string) {
			for (const char of text) {
				if (first) {
					first = false;
					if (char === "\uFEFF") continue;
				}
				if (afterCR) {
					afterCR = false;
					if (char === "\n") continue;
				}
				if (state === "quoted") {
					if (char === '"') state = "closed";
					else field += char;
				} else if (char === '"') {
					if (state === "closed") field += '"';
					else if (field) throw new Error("Start each quoted value with a quote.");
					state = "quoted";
				} else if (char === ",") nextField();
				else if (char === "\r" || char === "\n") {
					afterCR = char === "\r";
					nextRow();
				} else if (state === "closed") throw new Error("Check the text after a closing quote in your CSV.");
				else field += char;
			}
		},
		finish() {
			if (state === "quoted") throw new Error("Close each quoted value in your CSV.");
			if (field || row.length || state === "closed") nextRow();
			if (!headers || !entries.length) throw new Error("Add at least one recipient to your CSV.");
			return { headers, entries };
		},
	};
}

export function parseBulkCsv(source: string) {
	const reader = csvReader();
	reader.write(source);
	return reader.finish();
}

export async function parseBulkCsvFile(file: Blob) {
	const reader = csvReader();
	const stream = file.stream().pipeThrough(new TextDecoderStream()).getReader();
	try {
		for (;;) {
			const { value, done } = await stream.read();
			if (done) return reader.finish();
			reader.write(value);
		}
	} finally {
		await stream.cancel();
		stream.releaseLock();
	}
}

/** A field the writer can put in the message: its column name on screen, its key in each recipient's values. */
export type BulkField = { label: string; key: string };
export type BulkRow = { line: number; email: string; error?: string; recipient: Record<string, string> };
export type BulkList = { fields: BulkField[]; rows: BulkRow[] };

const EMAIL_HEADER = /^(?:e-?mail(?: address)?|البريد(?: الإلكتروني)?)$/i;

/**
 * Who a bulk message goes to, from what the writer pasted or dropped: a CSV with a header row (its email column found
 * by name, else by the column that holds addresses), or any list of addresses. Every entry keeps its line; a bad or
 * repeated address is kept with its reason so the review can say why it is skipped.
 */
export function readBulkList(source: string): BulkList {
	const firstLine = source.trimStart().split(/\r?\n/, 1)[0] ?? "";
	if (!firstLine.includes("@") && firstLine.includes(",")) return csvBulkList(parseBulkCsv(source));
	const seen = new Set<string>();
	return {
		fields: [],
		rows: parseRecipientText(source).map((entry, index) => {
			const email = entry.trim().toLowerCase();
			const error = !isValidRecipientAddress(email) ? "Not an email address" : seen.has(email) ? "Listed twice" : undefined;
			if (!error) seen.add(email);
			return { line: index + 1, email: entry, error, recipient: { email } };
		}),
	};
}

export function csvBulkList(csv: ReturnType<typeof parseBulkCsv>): BulkList {
	const byName = csv.headers.findIndex((header) => EMAIL_HEADER.test(header));
	const at = byName >= 0 ? byName : csv.headers
		.map((_header, index) => csv.entries.slice(0, 20).filter(({ values }) => values[index]?.includes("@")).length)
		.reduce((best, count, index, counts) => (count > counts[best]! ? index : best), 0);
	const seen = new Set<string>();
	const rows = csv.entries.map(({ values, line }) => {
		const email = values[at]?.trim().toLowerCase() ?? "";
		const error = values.length !== csv.headers.length ? "Check the number of columns" :
			!isValidRecipientAddress(email) ? "Not an email address" :
			values.some((value, i) => i !== at && value.length > 1024) ? "Shorten this person's details" :
			seen.has(email) ? "Listed twice" : undefined;
		if (!error) seen.add(email);
		const fields = Object.fromEntries(csv.headers.flatMap((_header, index) => index === at ? [] : [[`column-${index + 1}`, values[index] ?? ""]]));
		return { line, email: values[at] ?? "", error, recipient: { ...fields, email } };
	});
	return { fields: csv.headers.map((label, index) => ({ label, key: index === at ? "email" : `column-${index + 1}` })), rows };
}

/** A field as the composer writes it into the message: the typed node's HTML (shared/bulk-template.ts). */
export const mergeFieldHtml = ({ key, label }: BulkField) =>
	`<span ${MERGE_FIELD_ATTRIBUTE}="${escapeHtml(key)}" ${MERGE_FIELD_LABEL_ATTRIBUTE}="${escapeHtml(label)}">{{${escapeHtml(key)}}}</span>`;

/**
 * Where each person's first line goes: right after a short greeting paragraph ("Hi Sara,", "مرحباً،") when the message
 * opens with one, else at the very top. A person without a line gets the message as written (shared/bulk-template.ts).
 */
export function withFirstLine(html: string) {
	const paragraph = `<p>${mergeFieldHtml({ key: FIRST_LINE_KEY, label: "Opening line" })}</p><p></p>`;
	const opening = /^\s*<p\b[^>]*>([\s\S]*?)<\/p>(?:<p\b[^>]*>\s*(?:<br\s*\/?>)?\s*<\/p>)?/.exec(html);
	const words = opening?.[1]?.replace(/<[^>]*>/g, "").trim() ?? "";
	return opening && words.length <= 40 && /[,،:!]$/.test(words)
		? html.slice(0, opening.index + opening[0].length) + paragraph + html.slice(opening.index + opening[0].length)
		: paragraph + html;
}

/** One person's copy of the message, exactly as the server will build it. */
export function personalHtml(template: string, recipient: Record<string, string>) {
	return renderBulkTemplate(template, recipient, escapeHtml);
}

export function personalText(template: string, recipient: Record<string, string>) {
	return renderBulkTemplate(template, recipient);
}
