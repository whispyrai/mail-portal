const maxRows = 200;
export const bulkLimits = { bytes: 256 * 1024, recipients: maxRows, subject: 998, body: 64 * 1024 } as const;

export function parseBulkCsv(source: string) {
	const text = source.replace(/^\uFEFF/, "");
	const rows: string[][] = [];
	let row: string[] = [];
	let field = "";
	let state: "plain" | "quoted" | "closed" = "plain";
	const nextField = () => { row.push(field.trim()); field = ""; state = "plain"; };
	const nextRow = () => { nextField(); rows.push(row); row = []; };
	for (let i = 0; i < text.length; i++) {
		const char = text[i];
		if (state === "quoted") {
			if (char === '"' && text[i + 1] === '"') { field += '"'; i++; }
			else if (char === '"') state = "closed";
			else field += char;
		} else if (char === ",") nextField();
		else if (char === "\r" || char === "\n") {
			if (char === "\r" && text[i + 1] === "\n") i++;
			nextRow();
		} else if (state === "closed") throw new Error("Check the text after a closing quote in your CSV.");
		else if (char === '"') {
			if (field) throw new Error("Start each quoted value with a quote.");
			state = "quoted";
		} else field += char;
	}
	if (state === "quoted") throw new Error("Close each quoted value in your CSV.");
	if (field || row.length || state === "closed") nextRow();

	const [headers, ...records] = rows;
	if (!headers?.length || headers.length > 50 || headers.some((name) => !name || name.length > 64)) throw new Error("Add up to 50 named columns to your CSV.");
	if (new Set(headers).size !== headers.length) throw new Error("Give each CSV column a different name.");
	const entries = records.flatMap((values, index) => values.some(Boolean) ? [{ values, line: index + 2 }] : []);
	if (!entries.length || entries.length > maxRows) throw new Error(`Add between 1 and ${maxRows} recipients to your CSV.`);
	return { headers, entries };
}

export function previewBulkRows(csv: ReturnType<typeof parseBulkCsv>, emailColumn: string) {
	const at = csv.headers.indexOf(emailColumn);
	const seen = new Set<string>();
	return csv.entries.map(({ values, line }) => {
		const email = values[at]?.toLowerCase() ?? "";
		const error = values.length !== csv.headers.length ? "Check the number of columns" :
			!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || email.length > 320 ? "Check the email address" :
			values.some((value, i) => i !== at && value.length > 1024) ? "Shorten this recipient’s details" :
			seen.has(email) ? "Duplicate email address" : undefined;
		if (!error) seen.add(email);
		const fields = Object.fromEntries(csv.headers.flatMap((_header, index) => index === at ? [] : [[`column-${index + 1}`, values[index] ?? ""]]));
		return { line, email, error, recipient: { ...fields, email } };
	});
}

export function bulkTemplate(value: string, headers: string[], emailColumn: string) {
	return value.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (original, name: string) => {
		const index = headers.indexOf(name);
		return index < 0 ? original : name === emailColumn ? "{{email}}" : `{{column-${index + 1}}}`;
	});
}

export function mergePreview(template: string, values: Record<string, string>) {
	return template.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (_, field: string) => values[field] ?? "");
}
