import { accountNotice } from "../../shared/account-notice.ts";
import { Folders } from "../../shared/folders.ts";
import { htmlToText } from "../../shared/html-text.ts";
import type { InboxBundle } from "../../shared/conversation.ts";
import type { Env } from "../types.ts";
import { aiContextAsUntrustedData } from "./ai-input-bounds.ts";
import { readMessageHeaders } from "./ai/mail-signals.ts";
import { AiPaused, modelText, runTextModel } from "./ai/usage.ts";

/**
 * The facts the one Inbox list ranks by, read inside one mailbox. Which section a conversation lands in is decided
 * across the person's mailboxes (routes/inbox.ts), because "have we met this sender" spans all of them.
 */

/** A sender whose every message to us came within this long of their first is still meeting us for the first time. */
export const FIRST_CONTACT_SPAN_MS = 7 * 24 * 60 * 60 * 1000;

/** A notice asking for action is current this long; after that it was dealt with elsewhere or is past, and folds away. */
export const NOTICE_SPAN_MS = 14 * 24 * 60 * 60 * 1000;

/** An urgent account notice (disabled, payment failed, a new sign-in) holds the top of Needs You until Done, up to a quarter. */
export const URGENT_SPAN_MS = 90 * 24 * 60 * 60 * 1000;

/** The sender of the conversation's newest incoming message, lower case. */
const senderSql = (email: string) => `lower(COALESCE(${email}.sender, ''))`;

/**
 * Per Inbox conversation from a person: whether we ever wrote to its sender, when they first wrote to us,
 * the model's outreach answer and any Allow or Block. Rows read lightly; full rows come from the caller.
 */
export const PEOPLE_FACTS_SQL = `
	SELECT f.conversation_id, f.latest_at, f.latest_email_id, ${senderSql("e")} AS address,
		c.ai_label, c.outreach, (f.unread_count > 0) AS unread, NOT EXISTS(SELECT 1 FROM emails s WHERE COALESCE(s.thread_id, s.id) = f.conversation_id
			AND s.folder_id IN ('${Folders.SENT}', '${Folders.OUTBOX}') AND s.date > e.date) AS they_wrote_last,
		EXISTS(SELECT 1 FROM recipient_interactions r WHERE r.address = e.sender AND r.direction = 'sent')
			OR EXISTS(SELECT 1 FROM emails s WHERE COALESCE(s.thread_id, s.id) = f.conversation_id AND s.folder_id IN ('${Folders.SENT}', '${Folders.OUTBOX}'))
			AS we_wrote,
		(SELECT MIN(p.date) FROM emails p WHERE p.sender = e.sender COLLATE NOCASE AND p.folder_id NOT IN ('${Folders.JUNK}', '${Folders.TRASH}')) AS first_at,
		(SELECT d.decision FROM sender_decisions d WHERE d.address = e.sender) AS decision
	FROM conversation_folders f
	JOIN conversations c ON c.id = f.conversation_id
	JOIN emails e ON e.id = f.latest_email_id
	WHERE f.folder_id = '${Folders.INBOX}' AND f.category = 'people'
	ORDER BY f.latest_at DESC LIMIT 300`;

/** Every machine conversation in the Inbox, light: enough to bundle by sender and to spot the few that need action. */
export const MACHINE_ROWS_SQL = `
	SELECT f.conversation_id, f.latest_at, f.latest_email_id, ${senderSql("e")} AS address,
		COALESCE(NULLIF(trim(e.sender_name), ''), e.sender) AS name, e.subject, (f.unread_count > 0) AS unread
	FROM conversation_folders f JOIN emails e ON e.id = f.latest_email_id
	WHERE f.folder_id = '${Folders.INBOX}' AND f.category = 'updates'
	ORDER BY f.latest_at DESC LIMIT 3000`;

export type PeopleFact = {
	conversation_id: string; latest_at: string; latest_email_id: string; address: string;
	ai_label: string | null; outreach: number | null; unread: number; they_wrote_last: number; we_wrote: number; first_at: string | null; decision: "allowed" | "blocked" | null;
};
export type MachineRow = {
	conversation_id: string; latest_at: string; latest_email_id: string; address: string; name: string; subject: string | null; unread: number;
	/** An urgent account notice the sender's own domain signed. */
	urgent?: boolean;
};

/** The From domain passed our MX's DMARC check, or carries a DKIM signature of its own domain: the mail is really theirs. */
export function senderVerified(sender: string, rawHeaders: string | null) {
	const domain = (/<([^<>]+)>\s*$/.exec(sender)?.[1] ?? sender).split("@").at(-1)?.trim().toLowerCase() ?? "";
	const auth = readMessageHeaders(rawHeaders).find(({ key, value }) => key.toLowerCase() === "authentication-results" && /^(?:i=\d+;\s*)?mx\.cloudflare\.net\s*;/i.test(value))?.value.toLowerCase() ?? "";
	const parts = auth.split(";").map((part) => part.trim());
	const aligned = (signer?: string) => Boolean(signer) && (signer === domain || signer!.endsWith(`.${domain}`) || domain.endsWith(`.${signer}`));
	return Boolean(domain) && (parts.some((part) => part.startsWith("dmarc=pass") && /\bheader\.from=([^\s;]+)/.exec(part)?.[1] === domain)
		|| parts.some((part) => part.startsWith("dkim=pass") && aligned(/\bheader\.d=([^\s;]+)/.exec(part)?.[1])));
}

/** Machine rows, with the urgent account notices among them marked once their sender is verified. */
export function markUrgent(sql: SqlStorage, rows: MachineRow[]): MachineRow[] {
	return rows.map((row) => {
		if (accountNotice(row.subject) !== "urgent") return row;
		const mail = sql.exec<{ sender: string; raw_headers: string | null }>("SELECT sender, raw_headers FROM emails WHERE id = ?", row.latest_email_id).toArray()[0];
		return mail && senderVerified(mail.sender, mail.raw_headers) ? { ...row, urgent: true } : row;
	});
}

/** First contact for the newest conversations whose outreach is unknown: the model's one yes or no, at most a few per pass. */
export const UNSCREENED_SQL = `
	SELECT f.conversation_id, first.id AS email_id, first.subject, substr(COALESCE(first.body, ''), 1, 8000) AS body
	FROM conversation_folders f
	JOIN conversations c ON c.id = f.conversation_id
	JOIN emails e ON e.id = f.latest_email_id
	JOIN emails first ON first.id = (SELECT p.id FROM emails p WHERE COALESCE(p.thread_id, p.id) = f.conversation_id ORDER BY p.date LIMIT 1)
	WHERE f.folder_id = '${Folders.INBOX}' AND f.category = 'people' AND c.outreach IS NULL
		AND NOT EXISTS(SELECT 1 FROM recipient_interactions r WHERE r.address = e.sender AND r.direction = 'sent')
		AND NOT EXISTS(SELECT 1 FROM emails s WHERE COALESCE(s.thread_id, s.id) = f.conversation_id AND s.folder_id IN ('${Folders.SENT}', '${Folders.OUTBOX}'))
		AND NOT EXISTS(SELECT 1 FROM sender_decisions d WHERE d.address = e.sender)
	ORDER BY f.latest_at DESC LIMIT ?`;

/**
 * Is this the sender selling to us, judged on the first message of the conversation? Asked only of people we have never written to,
 * once per conversation, and cached on it. Returns true while unscreened first-contact mail remains.
 */
export async function screenFirstContacts(env: Env, sql: SqlStorage, mailboxId: string, batch = 4): Promise<boolean> {
	const rows = sql.exec<{ conversation_id: string; email_id: string; subject: string | null; body: string }>(UNSCREENED_SQL, batch).toArray();
	for (const row of rows) {
		try {
			const outreach = await runTextModel(env, { feature: "sender_screen", mailboxId }, {
				cacheVersion: ["outreach", 4, row.email_id],
				maxTokens: 4,
				messages: [
					{ role: "system", content: "You read the first email someone sent to a company. Answer yes only when the sender is selling to the company: the email names the sender's own product, service, platform, event or audience and asks the company to buy it, try it, list on it, vote for it, sponsor it, speak or exhibit at it, or partner on it. An event that offers the company sponsorship, speaking slots, exhibition space or partner packages is selling, also when it opens by thanking the company for its interest. Answer no for everything else, including a person who wants to use the company's own service, a request for help, a reply about something the company signed up for or started, an official notice, and a test or a message with no clear meaning. Answer with one word: yes or no." },
					aiContextAsUntrustedData(JSON.stringify({ subject: (row.subject ?? "").slice(0, 200), body: htmlToText(row.body).slice(0, 1500) }), { label: "MAIL", maxChars: 1800 }),
				],
				decode: (raw) => /^\s*yes\b/i.test(modelText(raw)),
			});
			sql.exec("UPDATE conversations SET outreach = ? WHERE id = ?", outreach ? 1 : 0, row.conversation_id);
		} catch (error) {
			if (error instanceof AiPaused) return false;
			// A failing answer leaves the conversation where people mail goes, in Needs you, and is not asked again.
			sql.exec("UPDATE conversations SET outreach = 0 WHERE id = ?", row.conversation_id);
		}
	}
	return rows.length === batch;
}

type Ref = InboxBundle["items"][number];
type Fact = PeopleFact & { mailboxId: string };
type Machine = MachineRow & { mailboxId: string };
const byNewest = <T extends { latest_at: string }>(a: T, b: T) => b.latest_at.localeCompare(a.latest_at);

/**
 * The one Inbox list. What the person owes comes first, across their mailboxes: people waiting on an answer, then
 * the machine notices that need action. Everyone else folds into one line per sender, with the first-time cold senders
 * in their own bundle to allow or block once. "Have we met this sender" is answered across every mailbox they own.
 */
export function sections(people: Fact[], machine: Machine[], shown: Set<string>, waiting: Set<string>, now = Date.now()) {
	const senders = new Map<string, { wrote: boolean; first: number; last: number; outreach: boolean; decision: Fact["decision"] }>();
	for (const fact of people) {
		const seen = senders.get(fact.address) ?? { wrote: false, first: Infinity, last: 0, outreach: false, decision: null };
		senders.set(fact.address, {
			wrote: seen.wrote || Boolean(fact.we_wrote),
			first: Math.min(seen.first, Date.parse(fact.first_at ?? fact.latest_at)),
			last: Math.max(seen.last, Date.parse(fact.latest_at)),
			outreach: seen.outreach || fact.outreach === 1,
			decision: seen.decision ?? fact.decision,
		});
	}
	const isNew = (address: string) => {
		const sender = senders.get(address)!;
		return !sender.wrote && !sender.decision && sender.outreach && sender.last - sender.first <= FIRST_CONTACT_SPAN_MS;
	};
	const ref = (row: { mailboxId: string; conversation_id: string; latest_email_id: string }): Ref => ({ mailboxId: row.mailboxId, conversationId: row.conversation_id, emailId: row.latest_email_id });
	const visible = people.filter((fact) => shown.has(fact.mailboxId) && !waiting.has(`${fact.mailboxId}\n${fact.conversation_id}`)).sort(byNewest);
	// With no AI answer yet, a conversation is owed while its newest message is theirs: reading it does not answer it.
	const owed = (fact: Fact) => fact.decision === "allowed" || fact.ai_label === "needs_reply" || (!fact.ai_label && Boolean(fact.they_wrote_last));
	const newSenders = visible.filter((fact) => isNew(fact.address));
	const people_owed = visible.filter((fact) => !isNew(fact.address) && owed(fact));
	// One notice per sender, its newest; urgent ones stay longer and rank above everything a person owes.
	const notices = new Map<string, Machine>();
	for (const row of machine.filter((row) => shown.has(row.mailboxId)).sort(byNewest)) {
		const current = now - Date.parse(row.latest_at) <= (row.urgent ? URGENT_SPAN_MS : NOTICE_SPAN_MS);
		if (current && (row.urgent || accountNotice(row.subject)) && !notices.has(row.address)) notices.set(row.address, row);
	}
	const urgent = [...notices.values()].filter((row) => row.urgent);
	const taken = new Set([...newSenders, ...people_owed, ...notices.values()].map((row) => `${row.mailboxId}\n${row.conversation_id}`));
	const bundles = new Map<string, InboxBundle>();
	const fold = (key: string, row: { mailboxId: string; conversation_id: string; latest_email_id: string; latest_at: string; unread: number }, name: string, address: string, subject: string | null) => {
		if (taken.has(`${row.mailboxId}\n${row.conversation_id}`)) return;
		const bundle = bundles.get(key) ?? { key, name, address, subject, latest_at: row.latest_at, unread: 0, items: [] };
		bundle.items.push(ref(row));
		bundle.unread += row.unread ? 1 : 0;
		bundles.set(key, bundle);
	};
	for (const fact of visible) fold(fact.address, fact, "", fact.address, null);
	for (const row of machine.filter((row) => shown.has(row.mailboxId)).sort(byNewest)) {
		fold(row.name.trim().toLowerCase() || row.address, row, row.name, row.address, row.subject);
	}
	return {
		needsYou: [...urgent, ...people_owed, ...[...notices.values()].filter((row) => !row.urgent)].map(ref),
		urgent: urgent.map(ref),
		newSenders: newSenders.map(ref),
		bundles: [...bundles.values()].sort(byNewest),
	};
}
