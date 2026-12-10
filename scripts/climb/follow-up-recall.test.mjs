import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { mailboxMigrations } from "../../workers/durableObject/migrations.ts";
import { followUpPageSql, followUpWaitingSql, prepareFollowUpText } from "../../workers/lib/ai/follow-up.ts";
import { applySqliteMigrations } from "../../workers/testing/sqlite-migrations.test.ts";
import { parseRecipientText } from "../../shared/recipient-addresses.ts";
import { sesProviderMessageId } from "../../workers/lib/thread-reference.ts";

const snapshots = process.env.CLIMB_FOLLOW_UP_SNAPSHOT;
const brands = ["whispyr", "wiser", "marquista", "1997visuals"];
const historicalAnchors = new Set(["alnahdiproperties.com", "rockyrealestate.com"]);
// The practice people who wrote back; Mohamed and Kiran are new contacts at Al Nahdi and Rocky.
const answeredContacts = /^(?:mohamed@alnahdi\.practice\.invalid|kiran@rocky\.practice\.invalid|silvia@ottomans-uae\.com|ismail\.alhammadi@alruwad\.ae|rahul@classicproperties\.ae)$/i;
const messageId = (id) => id?.replace(/^<|>$/g, "");

function matchingMailbox(db, byMessageId) {
	const matches = new Map();
	for (const { message_id, folder_id } of db.prepare("SELECT message_id, folder_id FROM emails").all()) {
		for (const { mailbox, folder } of byMessageId.get(messageId(message_id)) ?? []) {
			// A copy in Sent is much more identifying than shared incoming mail.
			const weight = folder_id === "sent" && folder.toLowerCase() === "sent" ? 10 : 1;
			matches.set(mailbox, (matches.get(mailbox) ?? 0) + weight);
		}
	}
	return [...matches].sort((a, b) => b[1] - a[1])[0];
}

function followUp(db, cutoff) {
	const select = db.prepare(followUpPageSql);
	const ids = new Set();
	let cursor = null;
	for (;;) {
		const rows = select.all(cutoff, cursor?.latest_at ?? null, 1, cursor?.conversation_id ?? "", 11);
		for (const row of rows) {
			assert(!ids.has(row.conversation_id), "Follow Up repeated a conversation");
			ids.add(row.conversation_id);
		}
		if (rows.length < 11) return ids;
		cursor = rows.at(-1);
	}
}

function automaticMail({ subject, raw_headers }) {
	if (/^(?:re:\s*)?(?:automatic repl|automated repl|auto[- ]repl|auto[- ]response|out of (?:the )?office)/i.test(subject?.trim() ?? "")) return true;
	try {
		return (JSON.parse(raw_headers ?? "[]") ?? []).some(({ key, value }) =>
			(/^(?:list-id|list-unsubscribe)$/i.test(key)) ||
			(/^auto-submitted$/i.test(key) && /^(?!no$).+/i.test(value?.trim() ?? "")) ||
			(/^x-auto-?(?:reply|respond|response)$/i.test(key)) ||
			(/^precedence$/i.test(key) && /^(?:bulk|list|junk|auto[-_]reply)$/i.test(value?.trim() ?? "")));
	} catch { return false; }
}

function exclusion(db, row) {
	const to = parseRecipientText(row.recipient ?? "");
	if (to.length && to.every((address) => address.split("@").at(-1) === row.sender.split("@").at(-1))) return "internal";
	if (/log review|whispyr-crm-backend|connector.*live test|deploy self-test|^inbound test |^fwd:.*دعوة تفويض/i.test(row.subject ?? "")) return "machine";
	const sourceId = messageId(row.message_id);
	const laterMail = db.prepare(`SELECT sender, in_reply_to, email_references, thread_id, subject, body, raw_headers FROM emails
		WHERE date >= ? AND id != ? AND folder_id NOT IN ('sent','draft','outbox','spam','suspicious','_cancelled_outbound')
		AND sender != ? COLLATE NOCASE`).all(row.latest_at, row.id, row.sender);
	if (laterMail.some((mail) => {
		if (automaticMail(mail) || /^(?:mailer-daemon|postmaster|no-?reply)@/i.test(mail.sender)) return false;
		let refs = [];
		try { refs = JSON.parse(mail.email_references ?? "[]"); } catch {}
		return to.some((address) => address.toLowerCase() === mail.sender.trim().toLowerCase()) || mail.thread_id === row.conversation_id || (sourceId && [mail.in_reply_to, ...(Array.isArray(refs) ? refs : [])].some((value) => {
			const ref = messageId(value);
			return ref && (ref === sourceId || sesProviderMessageId(ref) === sourceId);
		}));
	})) return "answered";
	const bounced = new Set(laterMail.filter((mail) => /^(?:mailer-daemon|postmaster)@/i.test(mail.sender) &&
		/^(?:delivery status notification.*failure|undeliver|mail delivery fail|delivery incomplete)/i.test(mail.subject ?? "")
		&& (!/^delivery incomplete/i.test(mail.subject) || /permanent/i.test(mail.body)))
		.flatMap(({ body }) => body?.toLowerCase().match(/[\w.+%-]+@[\w.-]+\.[\p{L}]{2,}/gu) ?? []));
	if (to.length && to.every((email) => bounced.has(email.toLowerCase()))) return "bounced";
	if (db.prepare(`SELECT 1 FROM emails WHERE folder_id = 'sent' AND id != ? AND recipient = ? COLLATE NOCASE
		AND subject = ? COLLATE NOCASE AND body = ? AND date >= ? AND julianday(date) < julianday(?) + 1 LIMIT 1`)
		.get(row.id, row.recipient, row.subject, row.body, row.latest_at, row.latest_at)) return "duplicate";
	return null;
}

test("real-v3 Sent Waiting recall across mailboxes, through every Follow Up page", { skip: !snapshots }, async (t) => {
	const all = [];
	for (const brand of brands) {
		const dir = mkdtempSync(join(tmpdir(), "mail-follow-up-"));
		try {
			const manifest = JSON.parse(readFileSync(join(snapshots, `${brand}.manifest.json`), "utf8"));
			const byMessageId = new Map(JSON.parse(readFileSync(manifest.corpus, "utf8"))
				.map((item) => [item.messageId, item.place]));
			const cutoff = new Date(manifest.builtAt).toISOString();
			execFileSync("tar", ["--zstd", "-xf", join(snapshots, `${brand}.tar.zst`), "-C", dir, "v3/do"]);
			const durable = join(dir, "v3/do");
			const files = join(durable, readdirSync(durable).find((name) => name.endsWith("-MailboxDO")));
			const matches = new Map();
			for (const file of readdirSync(files).filter((name) => name.endsWith(".sqlite"))) {
				const db = new DatabaseSync(join(files, file));
				try {
					const match = matchingMailbox(db, byMessageId);
					if (match && (!matches.has(match[0]) || match[1] > matches.get(match[0]).score)) {
						matches.set(match[0], { file, score: match[1] });
					}
				} finally { db.close(); }
			}
			for (const { address } of manifest.mailboxes.all) {
				const match = matches.get(address);
				if (!match) {
					assert.equal(manifest.countsByMailbox[address]?.sent ?? 0, 0, `Could not match ${address} to a snapshot mailbox`);
					all.push({ mailbox: address, waiting: 0, due: 0, found: 0, followUp: 0, excluded: 0 });
					continue;
				}
				const db = new DatabaseSync(join(files, match.file));
				try {
					applySqliteMigrations(db, mailboxMigrations);
					const waiting = db.prepare(`SELECT f.conversation_id, f.latest_at, e.id, e.recipient, e.sender,
						e.subject, e.body, e.message_id, c.ai_label
						FROM conversation_folders f JOIN conversations c ON c.id = f.conversation_id
						JOIN emails e ON e.id = f.latest_email_id
						WHERE f.folder_id = 'sent'`).all();
					const storedWaiting = waiting.filter(({ ai_label }) => ai_label === 'waiting');
					const due = storedWaiting.filter((row) => row.latest_at <= cutoff);
					const actual = followUp(db, cutoff);
					const excluded = {};
					const falsePositives = waiting.filter((row) => actual.has(row.conversation_id))
						.flatMap((row) => {
							const reason = exclusion(db, row);
							return ["answered", "bounced"].includes(reason) ? [{ id: row.id, reason }] : [];
						});
					const eligible = db.prepare(`SELECT f.conversation_id FROM conversation_folders f JOIN conversations c ON c.id = f.conversation_id
						JOIN emails e ON e.id = f.latest_email_id WHERE f.folder_id = 'sent' AND f.latest_at <= ?
						AND ${followUpWaitingSql("e", "f.conversation_id", "c.follow_up_dismissed_at")}`).all(cutoff);
					assert.deepEqual(actual, new Set(eligible.map(({ conversation_id }) => conversation_id)));
					let found = 0;
					let independentlyDue = 0;
					for (const row of due) {
						const reason = exclusion(db, row);
						if (!reason) independentlyDue++;
						if (actual.has(row.conversation_id)) {
							if (!reason) found++;
							continue;
						}
						assert(reason, `${address} missed due external outreach ${row.id}`);
						excluded[reason] = (excluded[reason] ?? 0) + 1;
					}
					assert.deepEqual(falsePositives, []);
					all.push({ mailbox: address, waiting: storedWaiting.length, due: due.length, found, independentlyDue, followUp: actual.size, excluded, falsePositives: falsePositives.length });
					if (address === "zeyad@whispyrcrm.com") {
						const outreach = due.filter(({ recipient, subject, latest_at }) => latest_at.startsWith("2026-06-07")
							&& /^Your CRM might be costing you deals/i.test(subject)
							&& parseRecipientText(recipient).some((mail) => historicalAnchors.has(mail.split("@").at(-1))));
						assert.equal(outreach.length, historicalAnchors.size);
						for (const row of outreach) {
							const domain = parseRecipientText(row.recipient).find((mail) => historicalAnchors.has(mail.split("@").at(-1))).split("@").at(-1);
							assert(actual.has(row.conversation_id), `Missing June 7 outreach to ${domain}: ${exclusion(db, row)}`);
							t.diagnostic(`June 7 anchor present: ${domain}`);
						}
						const responded = waiting.filter(({ recipient }) => parseRecipientText(recipient).some((mail) => answeredContacts.test(mail)));
						assert.equal(new Set(responded.flatMap(({ recipient }) => parseRecipientText(recipient).filter((mail) => answeredContacts.test(mail)))).size, 5);
						assert(responded.every((row) => !actual.has(row.conversation_id)));
						const pending = waiting.find((row) => actual.has(row.conversation_id));
						if (pending) t.diagnostic(`Prepared first-page body: ${Boolean(prepareFollowUpText(pending))}`);
					}
				} finally { db.close(); }
			}
		} finally { rmSync(dir, { recursive: true }); }
	}
	for (const row of all) t.diagnostic(JSON.stringify(row));
});
