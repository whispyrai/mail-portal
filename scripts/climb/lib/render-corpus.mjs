import { createHash } from "node:crypto";
import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { decodeHtmlEntities } from "../../../shared/html-entities.ts";
import { htmlToText } from "../../../shared/html-text.ts";
import { api, sessionCookie } from "./runtime.mjs";

export const enc = encodeURIComponent;
const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
export const readManifest = (dir, brand) => readJson(join(dir, `${brand}.manifest.json`));

function directory(state) {
	for (const file of globSync("v3/d1/**/*.sqlite", { cwd: state })) {
		const db = new DatabaseSync(join(state, file));
		if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='mailboxes'").get()) return db;
		db.close();
	}
	throw new Error("Missing snapshot mailbox directory");
}

export function prepareAccess(state, manifest, adminEmail) {
	const db = directory(state);
	const users = new Map(manifest.accounts.filter((a) => a.active).map((a) => [a.userId, a]));
	const admin = manifest.accounts.find((a) => a.email === adminEmail);
	if (!admin?.userId) throw new Error("Missing snapshot admin id");
	const selected = new Map();
	const regranted = [];
	try {
		const get = db.prepare("SELECT id, type, owner_user_id, is_active FROM mailboxes WHERE address = ?");
		const share = db.prepare("UPDATE mailboxes SET type = 'SHARED', owner_user_id = NULL, is_active = 1 WHERE id = ?");
		const grant = db.prepare("INSERT OR IGNORE INTO mailbox_memberships (mailbox_id,user_id,created_at) VALUES (?,?,?)");
		for (const [mailbox, count] of Object.entries(manifest.counts)) {
			if (!count) continue;
			const row = get.get(mailbox);
			if (!row) throw new Error("Manifest mailbox missing in restored D1");
			const account = row.type === "PERSONAL" ? users.get(row.owner_user_id)
				: [...users.values()].find((a) => a.mailboxes?.includes(row.id));
			if (account && row.is_active) selected.set(mailbox, account);
			else {
				// Personal ownership and inactive grants in the snapshot are immutable
				// outside this copy. Give the fixture admin a local shared grant here.
				share.run(row.id);
				grant.run(row.id, admin.userId, Date.now());
				selected.set(mailbox, admin);
				regranted.push({ mailbox, count });
			}
		}
	} finally {
		db.close();
	}
	return { selected, regranted };
}

export async function collectMessages(app, state, manifest, selected) {
	const ns = await app.mf.getDurableObjectNamespace("MAILBOX");
	const files = globSync("v3/do/**/*-MailboxDO/*.sqlite", { cwd: state });
	const byFile = new Map(files.map((file) => [file.split("/").at(-1), join(state, file)]));
	const rows = [];
	for (const [mailbox, count] of Object.entries(manifest.counts)) {
		const file = byFile.get(`${ns.idFromName(mailbox)}.sqlite`);
		if (!file && count) throw new Error("Cannot map a populated mailbox to its restored Durable Object");
		if (!file) continue;
		const db = new DatabaseSync(file, { readOnly: true });
		try {
			const emails = db.prepare(`SELECT e.id, e.folder_id, e.sender, e.body,
				EXISTS(SELECT 1 FROM email_body_objects p WHERE p.email_id = e.id) AS external
				FROM emails e ORDER BY e.id`).all();
			if (emails.length !== count) throw new Error(`Snapshot count mismatch (${emails.length} != ${count})`);
			for (const email of emails) rows.push({ ...email, mailbox, account: selected.get(mailbox) });
		} finally {
			db.close();
		}
	}
	return rows;
}

const rank = (value) => createHash("sha256").update(`g3r-v1:${value}`).digest("hex");
export function sampleMessages(rows, count) {
	if (count >= rows.length) return rows;
	const strata = new Map();
	for (const row of rows) {
		const key = `${row.folder_id}/${row.sender?.toLowerCase().split("@").at(-1)}`;
		if (!strata.has(key)) strata.set(key, []);
		strata.get(key).push({ row, rank: rank(`${row.mailbox}/${row.id}`) });
	}
	const groups = [...strata].map(([key, group]) => ({ rank: rank(key), group: group.sort((a, b) => a.rank.localeCompare(b.rank)) }))
		.sort((a, b) => a.rank.localeCompare(b.rank));
	const sample = [];
	for (let depth = 0; sample.length < count; depth++) {
		for (const { group } of groups) {
			if (group[depth]) sample.push(group[depth].row);
			if (sample.length === count) break;
		}
	}
	return sample;
}

export function sourceReader(app) {
	const cookies = new Map();
	return async (row) => {
		let body = row.body;
		if (row.external) {
			if (!cookies.has(row.account.email)) cookies.set(row.account.email, sessionCookie(app.baseUrl, row.account));
			const cookie = await cookies.get(row.account.email);
			const response = await fetch(`${app.baseUrl}/api/v1/mailboxes/${enc(row.mailbox)}/emails/${enc(row.id)}/body`, {
				headers: { cookie, origin: app.baseUrl }, signal: AbortSignal.timeout(8_000),
			});
			if (!response.ok) throw new Error(`External source unavailable (HTTP ${response.status})`);
			body = await response.text();
		}
		body ??= "";
		return {
			own: ["sent", "draft", "outbox"].includes(row.folder_id),
			text: htmlToText(body),
			// Every character the sender wrote, tags dropped and entities read once, for telling their literals from ours.
			literalText: decodeHtmlEntities(body.replace(/<(style|script|head)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ").replace(/<[^>]*>/g, " ")).replace(/\s+/g, ""),
			hasImages: /<(?:img|picture|svg)\b|\bbackground\s*=|\burl\s*\(/i.test(body),
		};
	};
}

export async function verifyAccess(app, row, cookie) {
	await api(app.baseUrl, cookie, `/api/v1/mailboxes/${enc(row.mailbox)}/emails/${enc(row.id)}`);
}
