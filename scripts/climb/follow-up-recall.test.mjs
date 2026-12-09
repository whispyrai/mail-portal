import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { mailboxMigrations } from "../../workers/durableObject/migrations.ts";
import { followUpPageSql, prepareFollowUpText } from "../../workers/lib/ai/follow-up.ts";
import { makeDraft } from "../../workers/lib/ai/drafts.ts";
import { COMPANY_NOTES } from "../../workers/lib/prompts.ts";
import { applySqliteMigrations } from "../../workers/testing/sqlite-migrations.test.ts";
import { parseRecipientText } from "../../shared/recipient-addresses.ts";
import { sesProviderMessageId } from "../../workers/lib/thread-reference.ts";

const snapshots = process.env.CLIMB_FOLLOW_UP_SNAPSHOT;
const brands = ["whispyr", "wiser", "marquista", "1997visuals"];
const anchors = new Set(["alnahdiproperties.com", "ottomans-uae.com", "alruwad.ae", "rockyrealestate.com"]);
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

function exclusion(db, row) {
	const to = parseRecipientText(row.recipient ?? "");
	if (to.length && to.every((address) => address.split("@").at(-1) === row.sender.split("@").at(-1))) return "internal";
	if (/log review|whispyr-crm-backend|connector.*live test|deploy self-test|^inbound test |^fwd:.*دعوة تفويض/i.test(row.subject ?? "")) return "machine";
	const sourceId = messageId(row.message_id);
	if (db.prepare(`SELECT in_reply_to, thread_id FROM emails
		WHERE date >= ? AND id != ? AND folder_id IN ('inbox', 'archive') AND sender != ? COLLATE NOCASE`)
		.all(row.latest_at, row.id, row.sender).some((mail) => {
			const ref = messageId(mail.in_reply_to);
			return mail.thread_id === row.conversation_id ||
				(sourceId && ref && (ref === sourceId || sesProviderMessageId(ref) === sourceId));
		})) return "answered";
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
			const cutoff = new Date(Date.parse(manifest.builtAt) - 3 * 86_400_000).toISOString();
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
						e.subject, e.body, e.message_id
						FROM conversation_folders f JOIN conversations c ON c.id = f.conversation_id
						JOIN emails e ON e.id = f.latest_email_id
						WHERE f.folder_id = 'sent' AND c.ai_label = 'waiting'`).all();
					const due = waiting.filter((row) => row.latest_at <= cutoff);
					const actual = followUp(db, cutoff);
					const excluded = {};
					let found = 0;
					for (const row of due) {
						if (actual.has(row.conversation_id)) { found++; continue; }
						const reason = exclusion(db, row);
						assert(reason, `${address} missed due external outreach ${row.id}`);
						excluded[reason] = (excluded[reason] ?? 0) + 1;
					}
					all.push({ mailbox: address, waiting: waiting.length, due: due.length, found, followUp: actual.size, excluded });
					if (address === "zeyad@whispyrcrm.com") {
						const outreach = due.filter(({ recipient, subject, latest_at }) => latest_at.startsWith("2026-06-07")
							&& /^Your CRM might be costing you deals/i.test(subject)
							&& parseRecipientText(recipient).some((mail) => anchors.has(mail.split("@").at(-1))));
						assert.equal(outreach.length, anchors.size);
						for (const row of outreach) assert(actual.has(row.conversation_id), `Missing June 7 outreach: ${row.id}`);
						t.diagnostic(`Follow-up sample: ${JSON.stringify(prepareFollowUpText(outreach[0]))}`);
						const arabic = db.prepare("SELECT id, sender, sender_name AS senderName, subject, body FROM emails WHERE id = ?")
							.get(manifest.keys["rep-arabic"].emailIds[address]);
						const draft = await makeDraft({}, {
							request: { kind: "reply", conversationId: arabic.id, messageId: arabic.id },
							mailboxId: address, actorUserId: "rep", shared: false, company: COMPANY_NOTES[brand],
							voice: null, examples: [], signature: "", thread: [arabic],
						});
						assert.match(draft.text, /في الديمو.*رقمي الواتساب/);
						assert.doesNotMatch(draft.text, /Ismail|زياد/u);
						t.diagnostic(`Arabic sample: ${JSON.stringify(draft.text)}`);
					}
				} finally { db.close(); }
			}
		} finally { rmSync(dir, { recursive: true }); }
	}
	for (const row of all) t.diagnostic(JSON.stringify(row));
});
