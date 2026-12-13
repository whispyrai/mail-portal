import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { globSync, mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { classifyMessage } from "../../../workers/lib/classify-message.ts";
import { mailWritingText } from "../../../workers/lib/ai/writing.ts";

const snapshot = process.env.CLIMB_G2_SNAPSHOT ?? join(homedir(), "climb/mail/snapshots/real-v3");
const fixture = readFileSync(new URL("../fixtures/message-classification-real-v3.jsonl", import.meta.url), "utf8")
	.trim().split("\n").map((row) => JSON.parse(row));

test("stored message classification meets the real-v3 acceptance thresholds", {
	skip: !process.env.CLIMB_GATES_REAL_SNAPSHOT && !process.env.CLIMB_G2_SNAPSHOT,
}, (t) => {
	const scratch = mkdtempSync(join(tmpdir(), "mail-classification-"));
	t.after(() => rmSync(scratch, { recursive: true, force: true }));
	const predicted = new Map();
	const wanted = new Set(fixture.map(({ id }) => id));
	for (const brand of new Set(fixture.map((sample) => sample.brand))) {
		const dir = join(scratch, brand);
		mkdirSync(dir);
		execFileSync("tar", ["--zstd", "-xf", join(snapshot, `${brand}.tar.zst`), "-C", dir, "v3/do"]);
		for (const file of globSync("v3/do/*-MailboxDO/*.sqlite", { cwd: dir })) {
			const db = new DatabaseSync(join(dir, file), { readOnly: true });
			for (const mail of db.prepare(`SELECT id, sender, sender_name AS senderName, subject, body, raw_headers AS rawHeaders, folder_id AS folder
				FROM emails`).iterate()) {
				if (!wanted.has(mail.id)) continue;
				predicted.set(mail.id, classifyMessage({ ...mail, sender: mail.sender ?? "", subject: mail.subject ?? "",
					body: mailWritingText(mail.body ?? "") }, mail.folder !== "inbox" && mail.folder === "sent"));
			}
			db.close();
		}
	}
	assert.ok(fixture.length >= 150);
	assert.equal(predicted.size, fixture.length, "the archived snapshot contains each labelled message");
	const misses = { person: [], critical: [], lookalike: [], company: [] };
	for (const row of fixture) {
		const actual = predicted.get(row.id);
		if ((actual.kind === "person") !== row.person) misses.person.push(row.id);
		if (actual.critical !== row.critical) misses.critical.push(row.id);
		if ((actual.authenticity === "lookalike") !== row.lookalike) misses.lookalike.push(row.id);
		if ("company" in row && actual.company !== row.company) misses.company.push({ id: row.id, actual: actual.company, expected: row.company });
	}
	t.diagnostic(JSON.stringify({ cases: fixture.length, person: fixture.length - misses.person.length, critical: fixture.length - misses.critical.length,
		lookalike: fixture.length - misses.lookalike.length, company: fixture.filter((row) => "company" in row).length - misses.company.length }));
	assert.ok(misses.person.length <= fixture.length * 0.05, JSON.stringify(misses.person));
	assert.ok(misses.critical.length <= fixture.length * 0.05, JSON.stringify(misses.critical));
	assert.deepEqual(misses.lookalike, []);
	assert.deepEqual(misses.company, []);
});

test("the real-v3 ledger tracks the hand-labelled asks, commitments, dates and facts", {
	skip: !process.env.CLIMB_GATES_REAL_SNAPSHOT && !process.env.CLIMB_G2_SNAPSHOT,
}, async (t) => {
	const { applyMigrations, mailboxMigrations } = await import("../../../workers/durableObject/migrations.ts");
	const { sqlStorage } = await import("../../../workers/testing/sqlite-migrations.test.ts");
	const { readConversationLedger } = await import("../../../workers/durableObject/conversation-ledger.ts");
	const gold = readFileSync(new URL("../fixtures/conversation-ledger-real-v3.jsonl", import.meta.url), "utf8")
		.trim().split("\n").map((row) => JSON.parse(row));
	assert.equal(gold.length, 30);
	const scratch = mkdtempSync(join(tmpdir(), "mail-ledger-"));
	t.after(() => rmSync(scratch, { recursive: true, force: true }));
	const checked = new Set();
	const issues = [];
	for (const brand of new Set(gold.map((sample) => sample.brand))) {
		const dir = join(scratch, brand);
		mkdirSync(dir);
		execFileSync("tar", ["--zstd", "-xf", join(snapshot, `${brand}.tar.zst`), "-C", dir, "v3/do"]);
		for (const file of globSync("v3/do/*-MailboxDO/*.sqlite", { cwd: dir })) {
			const db = new DatabaseSync(join(dir, file));
			const exists = db.prepare("SELECT 1 FROM emails WHERE COALESCE(thread_id, id) = ? LIMIT 1");
			const threads = gold.filter((row) => row.brand === brand && !checked.has(row.id) && exists.get(row.id));
			if (!threads.length) { db.close(); continue; }
			const sql = sqlStorage(db);
			const through58 = mailboxMigrations.findIndex(({ name }) => name === "58_message_understanding") + 1;
			applyMigrations(sql, mailboxMigrations.slice(0, through58));
			for (const row of threads) {
				const ledger = readConversationLedger(sql, row.id);
				assert.ok(ledger, row.id);
				const entries = [...ledger.asks, ...ledger.commitments].map(({ source }) => source).concat(ledger.facts);
				for (const cite of entries) {
					const mail = db.prepare("SELECT substr(body, 1, 24000) AS body FROM emails WHERE id = ?").get(cite.messageId);
					assert.equal(mailWritingText(mail.body ?? "").slice(cite.start, cite.end), cite.text, row.id);
				}
				for (const [type, by, prefix, text, state] of row.checks) {
					const cites = (source) => source.messageId.startsWith(prefix) && (text == null || source.text.includes(text));
					const has = (items) => items.some((item) => (!by || item.by === by) && cites(item.source) && (!state || item.status === state));
					const pass = type === "ask" ? has(ledger.asks) : type === "commitment" ? has(ledger.commitments)
						: type === "fact" ? ledger.facts.some(cites) : type === "date" ? ledger.dates.some(({ at, source }) => at === state && cites(source))
						: type === "no evidence" ? !entries.some(cites) : type === "no ask" ? !has(ledger.asks)
						: type === "no commitment" ? !has(ledger.commitments) : entries.length === 0;
					if (!pass) issues.push({ id: row.id, type, message: prefix, state });
				}
				checked.add(row.id);
			}
			db.close();
		}
	}
	assert.equal(checked.size, 30);
	assert.deepEqual(issues, []);
});
