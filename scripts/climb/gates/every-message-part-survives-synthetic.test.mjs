import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

// The S2 nets kill each of these breaks in the code they guard: a net that stays green with one of them in is no net.

const NETS = [
	"shared/every-message-part-survives.test.ts",
	"app/lib/every-message-part-survives.test.ts",
	"app/components/ui/every-message-part-survives-snapshot.test.ts",
];

const MUTANTS = [
	{ name: "the writer's edits can take a part out", file: "/app/lib/compose-document.ts",
		code: "partCounts(state.doc) === partCounts(tr.doc)", mutant: "true" },
	{ name: "an edit can put in or double the forwarded history", file: "/app/lib/compose-document.ts",
		code: "&& quotedKept(state.doc, tr.doc)", mutant: "" },
	{ name: "a From change goes into Undo history", file: "/app/lib/compose-document.ts",
		code: "const tr = programmatic(state.tr);", mutant: "const tr = programmatic(state.tr, true);" },
	{ name: "a From change keeps the old mailbox's sign-off", file: "/app/lib/compose-document.ts",
		code: "if (parts.signOff && !parts.signOff.node.attrs.edited) {", mutant: "if (false) {" },
	{ name: "Undo of a draft puts back the old signature", file: "/app/lib/compose-document.ts",
		code: "replaceWith(0, locateParts(state.doc).bodyTo, doc.slice(0, locateParts(doc).bodyTo).content)",
		mutant: "replaceWith(0, state.doc.content.size, doc.content)" },
	{ name: "the sign-off forgets it was edited", file: "/shared/message-parts.ts",
		code: "edited: new RegExp(", mutant: "edited: false && new RegExp(" },
	{ name: "two paragraphs' words run together", file: "/shared/message-parts.ts",
		code: `"$&\\n"`, mutant: `"$&"` },
	{ name: "an empty signature line reads as a line break", file: "/shared/message-parts.ts",
		code: "/^\\s*<br\\b[^>]*>\\s*$/iu.test(line!) ? \"\" : ", mutant: "" },
	{ name: "the sent copy loses its part markers", file: "/shared/message-parts.ts",
		code: "const signOff = parts.signOff ? `<p ${MESSAGE_PART_ATTRIBUTE}=\"sign-off\"", mutant: "const signOff = parts.signOff ? `<p ${sent ? \"data-x\" : MESSAGE_PART_ATTRIBUTE}=\"sign-off\"" },
	{ name: "an Arabic sentence cuts a merge field's key into runs", file: "/shared/message-parts.ts",
		code: "(${MERGE_FIELD_HTML.source}|<[^>]*>)", mutant: "(<[^>]*>)" },
	{ name: "a merge field's key sets the line's direction", file: "/shared/message-parts.ts",
		code: "textOf(html.replace(MERGE_FIELD_HTML, \"\"))", mutant: "textOf(html)" },
	{ name: "Re: votes on the direction", file: "/shared/bidi.ts",
		code: `const voting = text.replace(PREFIX, "")`, mutant: "const voting = text" },
	{ name: "runs of the other direction are not isolated", file: "/shared/bidi.ts",
		code: "if (!dir) return text ? [{ text }] : [];", mutant: "return text ? [{ text }] : [];" },
	{ name: "a phone-number line takes the page's direction", file: "/shared/bidi.ts",
		code: "return bidiLine(line, above ?? (/\\p{N}/u.test(line) ? \"ltr\" : null));", mutant: "return bidiLine(line, null);" },
];

for (const { name, file, code, mutant } of MUTANTS) {
	test(`the S2 nets kill: ${name}`, (t) => {
		const scratch = mkdtempSync(join(tmpdir(), "mail-parts-mutation-"));
		t.after(() => rmSync(scratch, { recursive: true, force: true }));
		const hook = join(scratch, "mutation.mjs");
		writeFileSync(hook, `
			import { registerHooks } from "node:module";
			registerHooks({ load(url, context, next) {
				const result = next(url, context);
				if (!url.endsWith(${JSON.stringify(file)})) return result;
				const source = String(result.source);
				const code = ${JSON.stringify(code)};
				if (!source.includes(code)) throw new Error("Mutation point moved: " + code);
				return { ...result, source: source.replace(code, () => ${JSON.stringify(mutant)}) };
			} });
		`);
		const { NODE_TEST_CONTEXT: _runner, ...env } = process.env;
		const result = spawnSync(process.execPath, ["--experimental-strip-types", "--import", hook, "--test", ...NETS], { encoding: "utf8", env, timeout: 120_000 });
		assert.equal(result.status, 1, result.stdout + result.stderr);
		assert.doesNotMatch(result.stdout + result.stderr, /Mutation point moved/u);
		assert.match(result.stdout, /^not ok/mu);
	});
}
