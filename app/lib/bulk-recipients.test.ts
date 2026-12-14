import assert from "node:assert/strict";
import test from "node:test";
import { mergeFieldHtml, parseBulkCsv, parseBulkCsvFile, personalHtml, personalText, readBulkList, withFirstLine } from "./bulk-recipients.ts";
import { labelledTemplate } from "../../shared/bulk-template.ts";

test("pasted addresses: 80 in, 2 bad and 1 repeat skipped with their reason", () => {
	const good = Array.from({ length: 77 }, (_, i) => `person${i}@partner.example`);
	const list = readBulkList([...good.slice(0, 40), "not-an-address", "Sara <PERSON3@partner.example>", ...good.slice(40), "broken@"].join("\n"));
	const skipped = list.rows.filter((row) => row.error);
	assert.equal(list.rows.length - skipped.length, 77);
	assert.deepEqual(skipped.map((row) => row.error), ["Not an email address", "Listed twice", "Not an email address"]);
	assert.equal(list.rows[0]!.recipient.email, "person0@partner.example");
});

test("a pasted line of commas is a list, not a CSV", () => {
	const list = readBulkList("a@x.co, b@y.co; c@z.co");
	assert.deepEqual(list.rows.map((row) => row.recipient.email), ["a@x.co", "b@y.co", "c@z.co"]);
});

test("an Arabic CSV finds its email column and fills each person's fields", () => {
	const list = readBulkList(`﻿البريد,الاسم,التفاصيل\r\n"USER@example.co","ملك أحمد","سطر أول\nسطر ثان"\r\nsecond@example.co,"عبد الله, علي","قال ""مرحباً"""`);
	assert.equal(list.rows[0]!.recipient.email, "user@example.co");
	assert.equal(list.rows[0]!.recipient["column-3"], "سطر أول\nسطر ثان");
	// The subject's field chips carry their keys; the Sent row shows them by their column names.
	const [email, name] = [list.fields[0]!, list.fields[1]!];
	const subject = `أهلاً {{${name.key}}} {{${email.key}}}`;
	assert.equal(personalText(subject, list.rows[1]!.recipient), "أهلاً عبد الله, علي second@example.co");
	assert.equal(labelledTemplate(subject, list.fields), "أهلاً {{الاسم}} {{البريد}}");
});

test("a CSV without an email header uses the column that holds addresses", () => {
	const list = readBulkList("name,contact\nFirst,one@example.co\nDuplicate,ONE@example.co\nBroken,missing\nMissing column");
	assert.deepEqual(list.rows.map(({ line, error }) => [line, error]), [
		[2, undefined], [3, "Listed twice"], [4, "Not an email address"], [5, "Check the number of columns"],
	]);
	assert.throws(() => parseBulkCsv('name,address\n"unclosed'), /quoted value/);
	assert.throws(() => parseBulkCsv("name,name\none,two"), /different name/);
});

test("the first line follows a greeting, or opens the message, with the blank line the writer keeps", () => {
	const name = mergeFieldHtml({ key: "column-2", label: "Name" });
	const line = mergeFieldHtml({ key: "first_line", label: "First line" });
	const greeted = withFirstLine(`<p>Hi ${name},</p><p></p><p>We launched.</p>`);
	assert.equal(greeted, `<p>Hi ${name},</p><p></p><p>${line}</p><p></p><p>We launched.</p>`);
	assert.equal(withFirstLine("<p>We launched a new plan for teams like yours.</p>"), `<p>${line}</p><p></p><p>We launched a new plan for teams like yours.</p>`);
	const sara = (first_line: string) => personalHtml(greeted, { "column-2": "Sara", first_line }).replace(/<span\b[^>]*>|<\/span>/gu, "");
	assert.equal(sara(""), "<p>Hi Sara,</p><p></p><p>We launched.</p>");
	assert.equal(sara("Saw your Cairo launch."), "<p>Hi Sara,</p><p></p><p>Saw your Cairo launch.</p><p></p><p>We launched.</p>");
});

test("streams a 25,000-row file without a row or file-size cap", async () => {
	const rows = Array.from({ length: 25_000 }, (_, i) => `user${i}@example.co,"سارة ""أحمد"""`);
	const csv = await parseBulkCsvFile(new Blob(["email,name\r\n", rows.join("\r\n")]));
	assert.equal(csv.entries.length, 25_000);
	assert.deepEqual(csv.entries.at(-1), { values: ["user24999@example.co", 'سارة "أحمد"'], line: 25001 });
});
