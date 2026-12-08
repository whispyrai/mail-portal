import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
import { build } from "esbuild";

const repo = new URL("../../../", import.meta.url).pathname;
const mail = join(homedir(), "climb/mail");
const standin = join(homedir(), "Documents/hesham-os/wiserchat/initiatives/team-mail-portal/climb/tool/lib/ai-standin.mjs");
export const BRANDS = ["whispyr", "wiser", "marquista", "1997visuals"];

import { sqliteD1 } from "./sqlite-d1.mjs";

export async function practice(ctx, gate, fn, { brands = BRANDS, port = gate === "g21" ? 5361 : Number(process.env.MAIL_A1_G22_PORT ?? 5362) } = {}) {
	const evidence = ctx.evidence(gate);
	const runDir = mkdtempSync(join(evidence, "run-"));
	const { startAiStandIn, readAiEnv } = await import(pathToFileURL(standin).href);
	const aiEnv = readAiEnv(join(mail, "ai.env"));
	if (!aiEnv) throw new Error("Practice Workers AI is not configured");
	const server = startAiStandIn({ host: "127.0.0.1", port, aiEnv, runDir });
	await once(server, "listening");
	const base = `http://127.0.0.1:${server.address().port}`;
	const ai = {
		async run(model, inputs) {
			const res = await fetch(`${base}/run?version=3`, {
				method: "POST",
				headers: { "mf-header-cf-consn-model-id": model, "content-type": "application/json" },
				body: JSON.stringify({ inputs }), signal: AbortSignal.timeout(45_000),
			});
			if (!res.ok) throw new Error(`Practice Workers AI ${res.status} for ${model}`);
			return res.json();
		},
		async toMarkdown(file) {
			const res = await fetch(`${base}/to-everything/markdown/transformer`, {
				method: "POST", headers: { "content-type": "application/json" },
				body: JSON.stringify({ files: [{ name: file.name, mimeType: file.blob.type, data: Buffer.from(await file.blob.arrayBuffer()).toString("base64") }] }),
				signal: AbortSignal.timeout(45_000),
			});
			if (!res.ok) throw new Error(`Practice toMarkdown ${res.status}`);
			return (await res.json()).result[0];
		},
	};
	try {
		const outfile = join(runDir, "slice.mjs");
		await build({
			stdin: {
				resolveDir: repo,
				contents: [
					...["drafts", "writing", "conversation", "usage", "projection"].map((name) =>
						`export * from "./workers/lib/ai/${name}.ts";`),
					'export { stripHtmlToText } from "./workers/lib/email-helpers.ts";',
					'export { createSemanticEmbeddingRunner, createSemanticIndexProvider } from "./workers/lib/semantic-provider.ts";',
					'export { createWorkersAiSemanticRichDocumentConverter } from "./workers/lib/semantic-attachment-converter.ts";',
					...[
						["ai-search-interpreter", "AiSearchInterpreter", "AiSearchInterpreter"],
						["conversation-intelligence", "ConversationIntelligence", "ConversationIntelligence"],
						["inbox-triage-suggestions", "InboxTriageSuggestions", "InboxTriageSuggestion"],
						["conversation-answer", "ConversationAnswer", "ConversationAnswer"],
						["relationship-brief", "RelationshipBrief", "RelationshipBrief"],
						["reply-refinement", "ReplyRefinement", "ReplyRefinement"],
					].map(([file, run, create]) =>
						`export { run${run}, create${create}Runtime } from "./workers/lib/${file}-runtime.ts";`),
				].join("\n"),
			},
			outfile, platform: "node", bundle: true, format: "esm",
		});
		const lib = await import(pathToFileURL(outfile).href);
		const world = [];
		try {
			const snapshots = ctx.snapshot ?? join(mail, "snapshots/v0");
			for (const brand of brands) world.push(loadBrand(brand, snapshots, runDir, ai, lib.mailWritingText));
			return await fn({ lib, world, runDir });
		} finally {
			for (const brand of world) brand.close();
		}
	} finally {
		await new Promise((resolve) => server.close(resolve));
	}
}

function loadBrand(brand, snapshots, runDir, ai, stripHtml) {
	const manifest = JSON.parse(readFileSync(join(snapshots, `${brand}.manifest.json`), "utf8"));
	const root = join(runDir, brand);
	mkdirSync(root);
	const restored = spawnSync("tar", ["--zstd", "-xf", join(snapshots, `${brand}.tar.zst`), "-C", root], { encoding: "utf8" });
	if (restored.status !== 0) throw new Error(`Could not restore ${brand}: ${restored.stderr}`);
	const doRoot = join(root, "v3/do");
	const doFolder = readdirSync(doRoot).find((f) => f.endsWith("-MailboxDO"));
	if (!doFolder) throw new Error(`No mailbox DO folder for ${brand}`);
	const dbs = readdirSync(join(doRoot, doFolder)).filter((f) => f.endsWith(".sqlite")).map((f) =>
		new DatabaseSync(join(doRoot, doFolder, f), { readOnly: true }));
	const d1Root = join(root, "v3/d1/miniflare-D1DatabaseObject");
	const d1File = readdirSync(d1Root).find((f) => f.endsWith(".sqlite"));
	if (!d1File) throw new Error(`No D1 database for ${brand}`);
	const db = new DatabaseSync(join(d1Root, d1File));
	const settings = new Map();
	const env = {
		BRAND: brand, DB: sqliteD1(db), AI: ai, AI_COST_REVIEW_USD: 10, AI_COST_ALERT_USD: 9,
		BUCKET: {
			async get(key) { return settings.has(key) ? { json: async () => JSON.parse(settings.get(key)) } : null; },
			async put(key, value) { settings.set(key, value); },
		},
	};
	const unescape = (v) => (v ?? "").replace(/^<|>$/g, "");
	const clean = (m) => ({ ...m, body: stripHtml(m.body ?? "") });
	const corpus = JSON.parse(readFileSync(join(mail, "corpus", brand, "index.json"), "utf8"));
	const senders = [...manifest.accounts.map(({ email }) => email), ...manifest.mailboxes.shared.map(({ address }) => address)];
	const boxes = new Map(senders.map((email) => {
		const match = dbs.map((sql) => ({ sql, n: sql.prepare(`SELECT COUNT(*) AS n FROM emails WHERE (folder_id='sent' AND lower(sender)=?) OR lower(recipient)=?`).get(email, email).n }))
			.sort((a, b) => b.n - a.n)[0];
		if (!match?.n) throw new Error(`Seed mailbox missing for ${email}`);
		return [email, match.sql];
	}));
	const company = {
		whatWeDo: manifest.company.sells,
		whoWeWriteTo: manifest.company.whoWeWriteTo ?? "",
		neverSay: manifest.company.neverSay.join("\n"),
		howWeSignOff: manifest.company.signOff,
		facts: manifest.company.facts ?? "",
	};
	return {
		manifest, brand, env, db, company,
		close() { for (const sql of dbs) sql.close(); db.close(); },
		mailbox(email) { return boxes.get(email); },
		month() {
			return {
				inbound: corpus.filter((m) => m.at.d >= -30).reduce((n, m) => n + m.place.filter((p) => p.folder.toLowerCase() !== "sent" && p.mailbox !== m.from).length, 0),
				sent: corpus.filter((m) => m.at.d >= -30).reduce((n, m) => n + m.place.filter((p) => p.folder.toLowerCase() === "sent").length, 0),
			};
		},
		dailyInbound() {
			const days = Array(30).fill(0);
			for (const m of corpus) {
				if (m.at.d > 0 || m.at.d < -29) continue;
				days[29 + m.at.d] += m.place.filter((p) => p.folder.toLowerCase() !== "sent" && p.mailbox !== m.from).length;
			}
			return days;
		},
		attachmentCount() {
			return dbs.reduce((sum, sql) => sum + sql.prepare("SELECT COUNT(*) AS n FROM attachments").get().n, 0);
		},

		history(email) {
			// The v0 builder imported synthetic Sent fixtures, so they have no send
			// actor rows. Attribute only entries the seed corpus explicitly credits.
			const proven = new Set(corpus.filter((m) => m.from.toLowerCase() === email && m.place.some((p) =>
				p.mailbox === email && p.folder.toLowerCase() === "sent")).map((m) => m.messageId));
			return boxes.get(email).prepare(`SELECT id, subject, body, recipient AS recipients, message_id FROM emails
				WHERE folder_id='sent' ORDER BY date DESC,id DESC`).all()
				.filter((m) => proven.has(unescape(m.message_id))).map(clean).filter((m) => m.body.trim());
		},
		cases(email, { allFolders = false } = {}) {
			const sql = boxes.get(email);
			const rows = sql.prepare(`SELECT id, subject, sender, recipient, body, thread_id, folder_id AS folderId FROM emails
				WHERE ${allFolders ? "folder_id IN ('inbox','archive')" : "folder_id='inbox'"} AND lower(COALESCE(sender,'')) != ? AND length(body) > 40
				ORDER BY date DESC, id DESC`).all(email);
			const seen = new Set();
			return rows.flatMap((m) => {
				const id = m.thread_id ?? m.id;
				if (seen.has(id)) return [];
				seen.add(id);
				const full = m.thread_id ? sql.prepare(`SELECT id, subject, sender, recipient, body, folder_id AS folderId FROM emails
					WHERE thread_id=? ORDER BY date ASC, id ASC`).all(id) : [m];
				const list = full.map(clean);
				const at = list.findIndex((x) => x.id === m.id);
				return [{ id, thread: list.slice(0, at + 1) }];
			});
		},
	};
}

export async function mapPool(values, size, run) {
	const result = new Array(values.length);
	let next = 0;
	await Promise.all(Array.from({ length: Math.min(values.length, size) }, async () => {
		while (next < values.length) {
			const index = next++;
			result[index] = await run(values[index], index);
		}
	}));
	return result;
}
