import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { classifyMessage } from "../../../workers/lib/classify-message.ts";
import { mailWritingText } from "../../../workers/lib/ai/writing.ts";

/**
 * G2's acceptance on synthetic mail (the real-v3 sample stays with the private snapshot, never in the repo): each message
 * is understood once (person or machine, critical from its genuine sender, lookalike, its company), and an upgraded
 * mailbox's ledger tracks the asks, commitments, dates and facts of each conversation, each cited to the exact words.
 */
const fixture = (name) => JSON.parse(readFileSync(new URL(`../fixtures/${name}`, import.meta.url), "utf8"));

/** Headers as a message arrives through Cloudflare: its trace, signed and aligned for `domain` when `auth` names one. */
function headersOf(mail) {
	const trace = mail.auth ? [
		{ key: "Received", value: "from mx.example by cloudflare-email.net (unknown) id x; Mon, 1 Mar 2027 09:00:00 +0000" },
		{ key: "Authentication-Results", value: `mx.cloudflare.net; dkim=pass header.d=${mail.auth} header.s=s1; dmarc=${mail.dmarc ?? "pass"} header.from=${mail.sender.split("@")[1]}; spf=pass smtp.mailfrom=${mail.sender}` },
		{ key: "Received-SPF", value: `pass (mx.cloudflare.net: domain of ${mail.sender} designates 192.0.2.1 as permitted sender)` },
		{ key: "Received", value: "from relay.example by mx.example; Mon, 1 Mar 2027 08:59:59 +0000" },
	] : [];
	return JSON.stringify([...trace, { key: "Date", value: "Mon, 1 Mar 2027 09:00:00 +0000" }, ...(mail.headers ?? []).map(([key, value]) => ({ key, value }))]);
}

test("each synthetic message is understood as labelled: person, critical from its genuine sender, lookalike, company", () => {
	const { cases } = fixture("message-classification-synthetic.json");
	const misses = [];
	for (const mail of cases) {
		const actual = classifyMessage({ sender: mail.sender, senderName: mail.name, subject: mail.subject, body: mailWritingText(mail.body), rawHeaders: headersOf(mail) });
		const got = { person: actual.kind === "person", critical: actual.critical, lookalike: actual.authenticity === "lookalike", ...("company" in mail.expect ? { company: actual.company } : {}) };
		if (JSON.stringify(got) !== JSON.stringify(mail.expect)) misses.push({ subject: mail.subject, got, expect: mail.expect });
	}
	assert.deepEqual(misses, []);
});

test("an upgraded mailbox's ledger tracks each synthetic conversation's asks, commitments, dates and facts", async () => {
	const { mailboxMigrations } = await import("../../../workers/durableObject/migrations.ts");
	const { applySqliteMigrations, sqlStorage } = await import("../../../workers/testing/sqlite-migrations.test.ts");
	const { drainMessageUnderstanding } = await import("../../../workers/durableObject/migrations-message-understanding.ts");
	const { readConversationLedger } = await import("../../../workers/durableObject/conversation-ledger.ts");
	const { threads } = fixture("conversation-ledger-synthetic.json");
	const db = new DatabaseSync(":memory:");
	const before58 = mailboxMigrations.findIndex(({ name }) => name === "58_message_understanding");
	applySqliteMigrations(db, mailboxMigrations.slice(0, before58));
	// The mail is there before the upgrade, as in a mailbox that is upgraded.
	const insert = db.prepare(`INSERT INTO emails (id, thread_id, folder_id, date, sender, sender_name, recipient, subject, body, read, message_id)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`);
	threads.forEach((thread, index) => thread.mail.forEach((mail, order) => {
		const ours = mail.by === "us";
		insert.run(mail.id, thread.id, ours ? "sent" : "inbox", new Date(Date.UTC(2027, 0, 10 + index, 9, order)).toISOString(),
			ours ? "sales@team.example" : `buyer${index}@buyers.example`, ours ? "Sales" : `Buyer ${index}`,
			ours ? `buyer${index}@buyers.example` : "sales@team.example", `Thread ${index}`, mail.body, `<${mail.id}@mail.example>`);
	}));
	applySqliteMigrations(db, mailboxMigrations);
	const sql = sqlStorage(db);
	drainMessageUnderstanding(sql);
	const issues = [];
	for (const thread of threads) {
		const ledger = readConversationLedger(sql, thread.id);
		assert.ok(ledger, thread.id);
		const entries = [...ledger.asks, ...ledger.commitments].map(({ source }) => source).concat(ledger.facts);
		for (const cite of entries) {
			const mail = db.prepare("SELECT body FROM emails WHERE id = ?").get(cite.messageId);
			assert.equal(mailWritingText(mail.body ?? "").slice(cite.start, cite.end), cite.text, `${thread.id} cites the exact words`);
		}
		for (const [type, by, message, text, state] of thread.checks) {
			const cites = (source) => source.messageId === message && (text == null || source.text.includes(text));
			const has = (items) => items.some((item) => (!by || item.by === by) && cites(item.source) && (!state || item.status === state));
			const pass = type === "ask" ? has(ledger.asks) : type === "commitment" ? has(ledger.commitments)
				: type === "fact" ? ledger.facts.some(cites) : type === "date" ? ledger.dates.some(({ at, source }) => at === state && cites(source))
				: type === "no evidence" ? !entries.some(cites) : type === "no ask" ? !has(ledger.asks)
				: type === "no commitment" ? !has(ledger.commitments) : entries.length === 0;
			if (!pass) issues.push({ thread: thread.id, type, message, state });
		}
	}
	assert.deepEqual(issues, []);
});
