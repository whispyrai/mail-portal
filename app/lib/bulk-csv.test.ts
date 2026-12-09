import assert from "node:assert/strict";
import test from "node:test";
import { bulkTemplate, mergePreview, parseBulkCsv, parseBulkCsvFile, previewBulkRows } from "./bulk-csv.ts";

test("maps an Arabic CSV and previews different personalized messages", () => {
	const headers = "البريد,الاسم,التفاصيل";
	const csv = parseBulkCsv(`\uFEFF${headers}\r\n"USER@example.invalid","ملك أحمد","سطر أول\nسطر ثان"\r\nsecond@example.invalid,"عبد الله, علي","قال ""مرحباً"""`);
	const rows = previewBulkRows(csv, "البريد");
	assert.equal(rows[0]?.recipient.email, "user@example.invalid");
	assert.equal(rows[0]?.recipient["column-3"], "سطر أول\nسطر ثان");
	assert.equal(rows[1]?.recipient["column-3"], 'قال "مرحباً"');
	const subject = bulkTemplate("أهلاً {{الاسم}} {{البريد}}", csv.headers, "البريد");
	assert.equal(mergePreview(subject, rows[1]!.recipient), "أهلاً عبد الله, علي second@example.invalid");
});

test("rejects malformed, duplicate and invalid recipients without hiding their lines", () => {
	const csv = parseBulkCsv("name,address\nFirst,one@example.invalid\nDuplicate,ONE@example.invalid\nBroken,missing\nMissing column");
	assert.deepEqual(previewBulkRows(csv, "address").map(({ line, error }) => [line, error]), [
		[2, undefined], [3, "Duplicate email address"], [4, "Check the email address"], [5, "Check the number of columns"],
	]);
	assert.throws(() => parseBulkCsv('name,address\n"unclosed'), /quoted value/);
	assert.throws(() => parseBulkCsv("name,name\none,two"), /different name/);
});

test("streams a 25,000-row file without a row or file-size cap", async () => {
	const rows = Array.from({ length: 25_000 }, (_, i) => `user${i}@example.invalid,"سارة ""أحمد"""`);
	const file = new Blob(["email,name\r\n", rows.join("\r\n")]);
	const csv = await parseBulkCsvFile(file);
	assert.equal(csv.entries.length, 25_000);
	assert.deepEqual(csv.entries.at(-1), { values: ["user24999@example.invalid", 'سارة "أحمد"'], line: 25001 });
});
