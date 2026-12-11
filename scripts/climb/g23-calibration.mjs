import { readFileSync } from "node:fs";

const [exportFile, keyFile] = process.argv.slice(2);
if (!exportFile || !keyFile) throw new Error("Usage: node scripts/climb/g23-calibration.mjs EXPORT.json PAGE.html.key.json");
const expected = new Map(JSON.parse(readFileSync(keyFile, "utf8")).map(({ id, expected }) => [id, expected]));
const { labels } = JSON.parse(readFileSync(exportFile, "utf8"));
if (expected.size !== 25 || new Set(labels.map(({ id }) => id)).size !== labels.length ||
	labels.some(({ id, sendable }) => !expected.has(id) || typeof sendable !== "boolean")) {
	throw new Error("The export does not match the 25-case answer key");
}
const agreements = labels.filter(({ id, sendable }) => expected.get(id) === sendable).length;
const result = { labelled: labels.length, agreements, status: labels.length !== 25 ? "incomplete" : agreements >= 22 ? "pass" : "fail" };
console.log(JSON.stringify(result));
process.exitCode = Number(result.status !== "pass");
