export const bulkLimits = { subject: 998, body: 64 * 1024 } as const;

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
