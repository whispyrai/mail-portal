import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CORPUS_VERSION, corpus } from "./corpus.mjs";
import { eml } from "./mail.mjs";
import { admin, api, brand as runtimeBrand, deliver, delay, migrate, run, sessionCookie, startApp, templatePort, work } from "./runtime.mjs";

const templates = join(work, "templates");
const runs = join(work, "runs");
export const mailbox = admin.email;
const enc = encodeURIComponent;

export function freshDir(prefix) {
	mkdirSync(runs, { recursive: true });
	return mkdtempSync(join(runs, `${prefix}-`));
}

async function emailIdsByMessageId(baseUrl, cookie) {
	const map = {};
	for (const folder of ["inbox", "done"]) {
		for (let page = 1; ; page++) {
			const { emails } = await api(baseUrl, cookie, `/api/v1/mailboxes/${enc(mailbox)}/emails?folder=${folder}&limit=100&page=${page}`);
			for (const row of emails) {
				const email = await api(baseUrl, cookie, `/api/v1/mailboxes/${enc(mailbox)}/emails/${enc(row.id)}`);
				map[String(email.message_id).replace(/^<|>$/g, "")] = row.id;
			}
			if (emails.length < 100) break;
		}
	}
	return map;
}

async function buildFixture(dir, log) {
	await migrate(dir);
	const app = await startApp({ stateDir: dir, port: templatePort });
	try {
		const cookie = await sessionCookie(app.baseUrl);
		const messages = corpus({ mailbox });
		log(`delivering ${messages.length} fixture messages through the email handler`);
		for (const message of messages) await deliver(app.baseUrl, { from: /<([^>]+)>/.exec(message.from)[1], to: mailbox, raw: message.raw });
		let ids = {};
		for (let attempt = 0; attempt < 60; attempt++) {
			ids = await emailIdsByMessageId(app.baseUrl, cookie);
			if (messages.every((message) => ids[message.messageId])) break;
			await delay(1_000);
		}
		const missing = messages.filter((message) => !ids[message.messageId]).map((message) => message.messageId);
		if (missing.length) throw new Error(`fixture mail never landed: ${missing.join(", ")}`);
		// A conversation is in one place: Done when every message of it was filed there, else the Inbox. The messages
		// the corpus marks read are read, by one command per conversation that names them.
		const commands = (body) => api(app.baseUrl, cookie, `/api/v1/mailboxes/${enc(mailbox)}/commands`, { method: "POST", body });
		const byConversation = Map.groupBy(messages, (message) => message.thread ?? message.messageId);
		for (const group of byConversation.values()) {
			const first = await api(app.baseUrl, cookie, `/api/v1/mailboxes/${enc(mailbox)}/emails/${enc(ids[group[0].messageId])}`);
			const conversationId = first.conversation_id ?? first.thread_id ?? first.id;
			const read = group.filter((message) => message.read).map((message) => ids[message.messageId]);
			if (read.length) await commands({ command: { kind: "read", read: true, emailIds: read }, conversationIds: [conversationId] });
			if (group.every((message) => message.folder === "archive")) await commands({ command: { kind: "place", place: "done" }, conversationIds: [conversationId] });
		}
		writeFileSync(join(dir, "fixture.json"), JSON.stringify({ mailbox, account: admin, ids }, null, "\t"));
	} finally {
		await app.stop();
	}
}

/** History through the admin importer (keeps dates): threads of 1-6 over six months, 70% inbox, 20% archive, 10% sent. */
async function importHistory(dir, count, log) {
	const app = await startApp({ stateDir: dir, port: templatePort + 1 });
	try {
		const cookie = await sessionCookie(app.baseUrl);
		log(`importing ${count} messages`);
		let next = 0;
		const worker = async () => {
			while (next < count) {
				const index = next++;
				const thread = Math.floor(index / 4);
				const folder = ["Inbox", "Inbox", "Inbox", "Inbox", "Inbox", "Inbox", "Inbox", "Archive", "Archive", "Sent"][index % 10];
				const raw = eml({ from: folder === "Sent" ? mailbox : `Client ${thread % 700} <client${thread % 700}@partner.example>`, to: folder === "Sent" ? `client${thread % 700}@partner.example` : mailbox, subject: `${index % 4 ? "Re: " : ""}Order ${thread} - delivery schedule`, messageId: `history-${index}@climb.example`, inReplyTo: index % 4 ? `history-${index - 1}@climb.example` : undefined, references: index % 4 ? [`history-${index - 1}@climb.example`] : [], date: new Date(Date.now() - (count - index) * 26 * 60_000).toISOString(), text: `Update ${index} on order ${thread}: the shipment leaves on schedule.` });
				const response = await fetch(`${app.baseUrl}/admin/import/${encodeURIComponent(mailbox)}?folder=${folder}`, { method: "POST", headers: { cookie, origin: app.baseUrl, "content-type": "message/rfc822" }, body: raw });
				if (!response.ok) throw new Error(`import ${index} -> ${response.status} ${await response.text()}`);
			}
		};
		await Promise.all(Array.from({ length: 16 }, worker));
	} finally {
		await app.stop();
	}
}

async function template(name, key, build, log) {
	const dir = join(templates, `${name}-${key}`);
	if (!existsSync(join(dir, "fixture.json"))) {
		log(`building ${name} state ${key}`);
		const scratch = freshDir(`${name}-build`);
		await build(scratch);
		mkdirSync(templates, { recursive: true });
		rmSync(dir, { recursive: true, force: true });
		cpSync(scratch, dir, { recursive: true });
		rmSync(scratch, { recursive: true, force: true });
	}
	const copy = freshDir(name);
	cpSync(dir, copy, { recursive: true });
	return { dir: copy, ...JSON.parse(readFileSync(join(copy, "fixture.json"), "utf8")) };
}

function stateKey() {
	const migrations = readdirSync(join(work, "tree/migrations")).join(",");
	return createHash("sha256").update(`${CORPUS_VERSION}:${migrations}:${readFileSync(join(work, "build.key"), "utf8")}`).digest("hex").slice(0, 12);
}

/** A fresh copy of the gates' own fixture mailbox, built once per corpus, migration set and build. */
export function fixtureState(log = () => {}) {
	return template("fixture", stateKey(), (dir) => buildFixture(dir, log), log);
}

/** The fixture mailbox plus `count` imported messages of history (G9's 10k-message mailbox). */
export function largeState(count, log = () => {}) {
	return template(`large${count}`, stateKey(), async (dir) => {
		const fixture = await fixtureState(log);
		cpSync(fixture.dir, dir, { recursive: true });
		rmSync(fixture.dir, { recursive: true, force: true });
		await importHistory(dir, count, log);
	}, log);
}

/** Restore a seed snapshot (<dir>/wiser.tar.zst + wiser.manifest.json) and pick its admin account. */
export async function snapshotState(snapshotDir, brand = runtimeBrand) {
	// A real snapshot keeps its mail settings and bodies under the brand's own bucket names. Built for the gates' private
	// buckets, the app lists conversations (Durable Objects) but answers 404 for every one of them: a world that looks
	// whole and is not.
	if (!process.env.CLIMB_GATES_REAL_SNAPSHOT) throw new Error("a real snapshot needs CLIMB_GATES_REAL_SNAPSHOT=1 (its R2 objects live under the brand's bucket names)");
	const dir = freshDir("snapshot");
	const result = await run("tar", ["--zstd", "-xf", join(snapshotDir, `${brand}.tar.zst`), "-C", dir]);
	if (result.code !== 0) throw new Error(`snapshot restore failed: ${result.output}`);
	const manifest = JSON.parse(readFileSync(join(snapshotDir, `${brand}.manifest.json`), "utf8"));
	const accounts = [];
	const visit = (value) => {
		if (!value || typeof value !== "object") return;
		if (typeof value.email === "string" && typeof value.password === "string") accounts.push(value);
		Object.values(value).forEach(visit);
	};
	visit(manifest);
	const account = accounts.find((entry) => entry.active !== false && /^admin$/i.test(entry.role))
		?? accounts.find((entry) => /admin/i.test(JSON.stringify(entry))) ?? accounts[0];
	if (!account) throw new Error("snapshot manifest names no account with a password");
	const root = existsSync(join(dir, "v3")) ? dir : join(dir, readdirSync(dir)[0]);
	// A deploy applies the D1 migrations added since the seed was cut; so does a restore.
	await migrate(root);
	// Sessions are signed with the secret the snapshot was cut with; without it every sign-in is refused.
	return { dir: root, mailbox: account.mailbox ?? account.email, account: { email: account.email, password: account.password }, ids: {}, jwtSecret: manifest.runtime?.secrets?.JWT_SECRET };
}
