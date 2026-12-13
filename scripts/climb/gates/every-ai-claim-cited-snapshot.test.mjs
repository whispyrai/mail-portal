import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { globSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { renderBriefLines } from "../../../workers/lib/ai/conversation.ts";
import { renderDraftLines } from "../../../workers/lib/ai/draft-lines.ts";
import { draftLanguage } from "../../../workers/lib/ai/draft-language.ts";
import { briefClaim, buildEvidencePack } from "../../../workers/lib/ai/evidence.ts";
import { mailWritingText } from "../../../workers/lib/ai/writing.ts";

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

test("every extracted Brief and draft claim on the real-v3 threads has the cited words", {
	skip: !process.env.CLIMB_GATES_REAL_SNAPSHOT,
}, (t) => {
	const scratch = mkdtempSync(join(tmpdir(), "mail-ai-claims-"));
	t.after(() => rmSync(scratch, { recursive: true, force: true }));
	const snapshot = process.env.CLIMB_G2_SNAPSHOT ?? join(homedir(), "climb/mail/snapshots/real-v3");
	const samples = readFileSync(new URL("../fixtures/conversation-ledger-real-v3.jsonl", import.meta.url), "utf8")
		.trim().split("\n").map((row) => JSON.parse(row));
	const remaining = new Set(samples.map(({ id }) => id));
	let claims = 0;
	for (const [brand, cases] of Map.groupBy(samples, ({ brand }) => brand)) {
		const dir = join(scratch, brand);
		mkdirSync(dir);
		execFileSync("tar", ["--zstd", "-xf", join(snapshot, `${brand}.tar.zst`), "-C", dir, "v3/do"]);
		for (const file of globSync("v3/do/*-MailboxDO/*.sqlite", { cwd: dir })) {
			const db = new DatabaseSync(join(dir, file), { readOnly: true });
			const read = db.prepare(`SELECT id, subject, sender, folder_id AS folderId, date, substr(body, 1, 14000) AS body
				FROM emails WHERE COALESCE(thread_id, id) = ? ORDER BY date, id`);
			for (const { id } of cases.filter((row) => remaining.has(row.id))) {
				const thread = read.all(id).map((row) => ({ ...row, sender: row.sender ?? "", subject: row.subject ?? "", body: mailWritingText(row.body ?? "") }));
				if (!thread.length) continue;
				remaining.delete(id);
				const pack = buildEvidencePack({ mailboxId: "", thread, targetId: thread.at(-1)?.id });
				for (const span of pack.evidence.filter(({ kind }) => kind === "body")) {
					const mail = thread.find((row) => row.id === span.messageId);
					assert.equal(mail.body.slice(span.start, span.end), span.text);
					const valid = { kind: "claim", ...briefClaim(span) };
					const options = { language: draftLanguage(span.text), following: false };
					const draft = renderDraftLines([valid], pack.evidence, options)[0];
					const brief = renderBriefLines([valid], pack.evidence);
					if (draft.source === "evidence") assert.equal(draft.citations[0].text, span.text);
					for (const line of brief) assert.equal(line.spans[0].text, span.text);
					const forged = { ...valid, text: `${valid.text} EGP 1234567` };
					assert.equal(renderDraftLines([forged], pack.evidence, options)[0].source, "owner");
					assert.deepEqual(renderBriefLines([forged], pack.evidence), []);
					claims++;
				}
			}
			db.close();
		}
	}
	assert.equal(remaining.size, 0);
	assert.ok(claims > 250);
	t.diagnostic(`${claims} source spans from ${samples.length} real-v3 conversations`);
});
