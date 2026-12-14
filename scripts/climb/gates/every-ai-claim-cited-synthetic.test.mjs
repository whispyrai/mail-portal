import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("the invariant kills a validator that accepts every statement from a known message", (t) => {
	const scratch = mkdtempSync(join(tmpdir(), "mail-ai-mutation-"));
	t.after(() => rmSync(scratch, { recursive: true, force: true }));
	const hook = join(scratch, "mutation.mjs");
	writeFileSync(hook, `
		import { registerHooks } from "node:module";
		registerHooks({ load(url, context, next) {
			const result = next(url, context);
			if (!url.endsWith("/workers/lib/ai/evidence.ts")) return result;
			const source = String(result.source);
			const code = " && source.text.trim() === line.text";
			if (!source.includes(code)) throw new Error("Mutation point moved");
			return { ...result, source: source.replace(code, "") };
		} });
	`);
	const { NODE_TEST_CONTEXT: _runner, ...env } = process.env;
	const result = spawnSync(process.execPath, ["--experimental-strip-types", "--import", hook,
		"workers/lib/ai/every-ai-claim-cited.test.ts"], { encoding: "utf8", env });
	assert.equal(result.status, 1, result.stdout + result.stderr);
	assert.match(result.stdout, /not ok.*draft and Brief reject mutations/u);
	assert.match(result.stdout, /\+ 'evidence'[\s\S]*- 'owner'/u);
});

test("the invariant kills a validator that trusts the model's conversational kind", (t) => {
	const scratch = mkdtempSync(join(tmpdir(), "mail-ai-prose-mutation-"));
	t.after(() => rmSync(scratch, { recursive: true, force: true }));
	const hook = join(scratch, "mutation.mjs");
	writeFileSync(hook, `
		import { registerHooks } from "node:module";
		registerHooks({ load(url, context, next) {
			const result = next(url, context);
			if (!url.endsWith("/workers/lib/ai/draft-prose.ts")) return result;
			const source = String(result.source);
			const code = "return conversational[language][kind].test(sentence);";
			if (!source.includes(code)) throw new Error("Mutation point moved");
			return { ...result, source: source.replace(code, "return true;") };
		} });
	`);
	const { NODE_TEST_CONTEXT: _runner, ...env } = process.env;
	const result = spawnSync(process.execPath, ["--experimental-strip-types", "--import", hook,
		"workers/lib/ai/every-ai-claim-cited.test.ts"], { encoding: "utf8", env });
	assert.equal(result.status, 1, result.stdout + result.stderr);
	assert.match(result.stdout, /not ok.*conversational kinds cannot smuggle/u);
	assert.match(result.stdout, /\+ 'shell'[\s\S]*- undefined/u);
});
