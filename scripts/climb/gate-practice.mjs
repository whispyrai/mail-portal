import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
import { build } from "esbuild";

const repo = new URL("../../", import.meta.url).pathname;
const mail = join(homedir(), "climb/mail");
const standin = join(homedir(), "Documents/hesham-os/wiserchat/initiatives/team-mail-portal/climb/tool/lib/ai-standin.mjs");
export const BRANDS = ["whispyr", "wiser", "marquista", "1997visuals"];

import { sqliteD1 } from "../../workers/testing/sqlite-d1.mjs";

export async function practice(ctx, gate, fn, { brands = BRANDS, port = gate === "g21" ? Number(process.env.CLIMB_AI_PORT ?? 5411) : Number(process.env.MAIL_A1_G22_PORT ?? 5412) } = {}) {
	const evidence = ctx.evidence(gate);
	const runDir = mkdtempSync(join(evidence, "run-"));
	const providerTimeout = gate === "g21" ? 90_000 : 45_000;
	/** @type {import("node:http").Server | undefined} */
	let server;
	let connection;
	const connect = () => connection ??= (async () => {
		if (process.env.CLIMB_AI_OFFLINE === "1") throw new Error("Practice AI disabled for offline verification");
		const { startAiStandIn, readAiEnv } = await import(pathToFileURL(standin).href);
		const aiEnv = readAiEnv(join(mail, "ai.env"));
		if (!aiEnv) throw new Error("Practice Workers AI is not configured");
		const started = startAiStandIn({ host: "127.0.0.1", port, aiEnv, runDir });
		server = started;
		await once(started, "listening");
		const address = started.address();
		if (!address || typeof address === "string") throw new Error("Practice AI did not bind a TCP port");
		return `http://127.0.0.1:${address.port}`;
	})();
	const close = async () => {
		const started = server;
		if (started?.listening) await new Promise((resolve) => started.close(resolve));
	};
	const ai = {
		async run(model, inputs) {
			const base = await connect();
			const res = await fetch(`${base}/run?version=3`, {
				method: "POST",
				headers: { "mf-header-cf-consn-model-id": model, "content-type": "application/json" },
				body: JSON.stringify({ inputs }), signal: AbortSignal.timeout(providerTimeout),
			});
			if (!res.ok) throw new Error(`Practice Workers AI ${res.status} for ${model}`);
			if (inputs.stream && res.headers.get("content-type")?.includes("text/event-stream")) return res.body;
			return res.json();
		},
		async toMarkdown(file) {
			const base = await connect();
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
					...["drafts", "draft-language", "writing", "conversation", "usage", "projection", "model-rates", "follow-up", "replyable-mail"].map((name) =>
						`export * from "./workers/lib/ai/${name}.ts";`),
					'export { classifyMessage } from "./workers/lib/classify-message.ts";',
					'export { emptyLedger, addMessageEvidence } from "./workers/lib/conversation-evidence.ts";',
					'export { reviewLedgerArrival } from "./workers/lib/conversation-evidence-model.ts";',
					'export { refineMessageClassification } from "./workers/lib/classify-message-model.ts";',
					'export { stripHtmlToText, textToHtml } from "./workers/lib/email-helpers.ts";',
					'export { foldArabicSql } from "./shared/arabic-search.ts";',
					'export { emailAddress as parseAddress } from "./workers/lib/ai/replyable-mail.ts";',
					'export { attachmentNames } from "./workers/lib/ai/thread.ts";',
					'export { htmlToParts, partsToHtml, signatureParts } from "./shared/message-parts.ts";',
					'export { COMPANY_NOTES } from "./workers/lib/prompts.ts";',
					'export { defaultMailboxSignature, learnMailboxSignature, normalizeEffectiveSignature, resolveMailboxSignature, signatureSamplesSql, SIGNATURE_COMPANY } from "./workers/lib/mailbox-signature-settings.ts";',
					'export { textDirection } from "./shared/bidi.ts";',
					'export { createSemanticEmbeddingRunner, createSemanticIndexProvider } from "./workers/lib/semantic-provider.ts";',
					'export { createWorkersAiSemanticRichDocumentConverter } from "./workers/lib/semantic-attachment-converter.ts";',
					...[
						["ai-search-interpreter", "AiSearchInterpreter", "AiSearchInterpreter"],
						["relationship-brief", "RelationshipBrief", "RelationshipBrief"],
					].map(([file, run, create]) =>
						`export { run${run}, create${create}Runtime } from "./workers/lib/${file}-runtime.ts";`),
				].join("\n"),
			},
			outfile, platform: "node", bundle: true, format: "esm",
		});
		const lib = await import(pathToFileURL(outfile).href);
		const snapshots = ctx.snapshot ?? join(mail, "snapshots/real-v0");
		const realVoices = JSON.parse(readFileSync(process.env.CLIMB_REAL_VOICES ?? join(mail, "scratch/a1/real-voice/voices.json"), "utf8"));
		const profiles = brands.map((brand) => ({
			brand,
			manifest: JSON.parse(readFileSync(join(snapshots, `${brand}.manifest.json`), "utf8")),
			history: (email) => realVoices[brand].history[email] ?? { sentCount: 0, usable: 0, threads: 0, proseFamilies: 0, samples: [] },
		}));
		const withBrand = async (profile, measure) => {
			let restored;
			try {
				restored = loadBrand(profile, snapshots, runDir, ai, lib);
				return await measure(restored);
			} finally {
				restored?.close();
				rmSync(join(runDir, profile.brand), { recursive: true, force: true });
			}
		};
		return await fn({ lib, profiles, withBrand, runDir });
	} finally {
		await close();
		if (gate === "g23" && process.env.CLIMB_G23_SPLIT === "hold-out") {
			const callFile = join(runDir, "ai-calls.jsonl");
			if (existsSync(callFile)) {
				const meters = readFileSync(callFile, "utf8").trim().split("\n").filter(Boolean).map((line) => {
					const { reply: _reply, errors: _errors, ...meter } = JSON.parse(line);
					return JSON.stringify(meter);
				});
				writeFileSync(callFile, meters.join("\n") + "\n", { mode: 0o600 });
			}
		}
	}
}

function loadBrand({ brand, manifest, history }, snapshots, runDir, ai, lib) {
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
	if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'ai_inference_leases'").get()) {
		db.exec(readFileSync(new URL("../../migrations/0025_create_ai_inference_leases.sql", import.meta.url), "utf8"));
	}
	const r2Root = join(root, "v3/r2");
	const r2 = readdirSync(join(r2Root, "miniflare-R2BucketObject")).filter((f) => f.endsWith(".sqlite")).map((f) =>
		new DatabaseSync(join(r2Root, "miniflare-R2BucketObject", f), { readOnly: true }));
	const blobDirs = readdirSync(r2Root).map((name) => join(r2Root, name, "blobs")).filter(existsSync);
	const blobPath = (key) => {
		const blob = r2.map((objectDb) => objectDb.prepare("SELECT blob_id FROM _mf_objects WHERE key=?").get(key))
			.find(Boolean)?.blob_id;
		return blob && blobDirs.map((dir) => join(dir, blob)).find(existsSync);
	};
	const settings = new Map();
	const env = {
		BRAND: brand, DB: sqliteD1(db), AI: ai, AI_COST_REVIEW_USD: 10, AI_COST_ALERT_USD: 9,
		BUCKET: {
			async get(key) {
				const file = settings.has(key) ? null : blobPath(key);
				const text = settings.get(key) ?? (file ? readFileSync(file, "utf8") : null);
				return text === null ? null : { json: async () => JSON.parse(text) };
			},
			async put(key, value) { settings.set(key, value); },
		},
	};
	const unescape = (v) => (v ?? "").replace(/^<|>$/g, "");
	const clean = (sql, m) => {
		const evidence = (body) => {
			const message = { ...m, sender: m.sender ?? "", subject: m.subject ?? "", body: lib.mailWritingText(body) };
			return { ...message, classification: lib.classifyMessage(message, m.folderId === "sent") };
		};
		const attachmentNames = lib.attachmentNames(sql.prepare("SELECT filename, disposition FROM attachments WHERE email_id=? ORDER BY rowid").all(m.id));
		if (m.body) return { ...evidence(m.body), attachmentNames };
		const parts = sql.prepare(`SELECT r2_key FROM email_body_objects WHERE email_id=?
			ORDER BY content_type='text/html' DESC, part_index`).all(m.id);
		const body = parts.map(({ r2_key }) => blobPath(r2_key)).find(Boolean);
		return { ...evidence(body ? readFileSync(body, "utf8") : ""), attachmentNames };
	};
	const corpus = JSON.parse(readFileSync(manifest.corpus, "utf8"));
	// The cases kept as regressions are named in the snapshot, beside the mail they come from, never in the repo.
	const regressionFile = join(snapshots, "regression-keys.json");
	const regressionKeys = new Set(existsSync(regressionFile) ? JSON.parse(readFileSync(regressionFile, "utf8")) : []);
	const topUps = new Set(Object.values(manifest.keys ?? {}).filter((m) => m.source === "top-up").map((m) => m.messageId));
	const realIds = new Map(manifest.mailboxes.all.map(({ address }) => [address, new Set()]));
	for (const item of corpus) {
		if (item.source === "top-up" || topUps.has(item.messageId)
			// R1's index predates source labels. Its fixture builder reserves this Message-ID domain.
			|| (item.source == null && /^[a-f\d]{32}@practice\.invalid$/i.test(item.messageId))) continue;
		for (const { mailbox } of item.place) realIds.get(mailbox)?.add(item.messageId);
	}
	const stored = dbs.map((sql) => ({
		sql, ids: sql.prepare("SELECT id, message_id FROM emails").all(),
	}));
	const boxes = new Map([...realIds].flatMap(([email, ids]) => {
		const anchors = new Set(Object.values(manifest.keys ?? {}).filter((m) => m.source === "real").map((m) => m.emailIds[email]).filter(Boolean));
		const match = stored.map(({ sql, ids: rows }) => ({ sql,
			n: rows.filter((m) => ids.has(unescape(m.message_id)) || anchors.has(m.id)).length,
		})).sort((a, b) => b.n - a.n)[0];
		if (!match?.n && ids.size) throw new Error(`Seed mailbox missing for ${email}`);
		return match?.n ? [[email, { sql: match.sql, real: (m) => ids.has(unescape(m.message_id)) || anchors.has(m.id) }]] : [];
	}));
	const active = new Set(manifest.accounts.filter((a) => a.active !== false && !a.detached).map((a) => a.email));
	const activeMailboxes = new Set(manifest.mailboxes.all.filter((mailbox) =>
		mailbox.active !== false && (active.has(mailbox.owner) || (mailbox.shared && mailbox.members.some((member) => active.has(member))))
	).map(({ address }) => address));
	const activity = () => {
		const empty = () => ({ sent: 0, inbound: 0, people: 0, ambiguous: 0, briefs: 0, translations: 0, draftArrivals: 0, files: 0 });
		const days = new Map();
		const tables = new Map([...boxes].map(([address, { sql }]) => [address, {
			sql, messages: sql.prepare(`SELECT id, subject, sender, sender_name AS senderName, raw_headers AS rawHeaders, folder_id AS folderId, recipient, body, thread_id
				FROM emails WHERE message_id IN (?, ?) ORDER BY date DESC LIMIT 1`),
			files: sql.prepare("SELECT COUNT(*) AS n FROM attachments WHERE email_id=?"),
			thread: sql.prepare("SELECT COUNT(*) AS n FROM emails WHERE thread_id=?"),
		}]));
		for (const { messageId, place, at } of corpus) {
			if (!Number.isInteger(at.d) || at.d > 0) continue;
			const day = days.get(at.d) ?? empty();
			days.set(at.d, day);
			for (const { mailbox, folder } of place) {
				if (!activeMailboxes.has(mailbox) || !realIds.get(mailbox)?.has(messageId)) continue;
				const box = tables.get(mailbox);
				if (!box) continue;
				const row = box.messages.get(messageId, `<${messageId}>`);
				if (!row) continue;
				const mail = clean(box.sql, { ...row, sender: row.sender ?? "", subject: row.subject ?? "" });
				day.files += box.files.get(mail.id).n;
				if (folder.toLowerCase() === "sent") {
					if (mail.classification.kind !== "person") continue;
					day.sent++;
					if (mail.classification.needsModelLabel) day.ambiguous++;
					continue;
				}
				if (["draft", "drafts", "outbox", "spam", "trash"].includes(folder.toLowerCase())) continue;
				day.inbound++;
				if (mail.classification.kind !== "person") continue;
				day.people++;
				const rule = mail.classification.needsModelLabel ? undefined : mail.classification.label;
				if (rule === undefined) day.ambiguous++;
				if (lib.isReplyableDraftMail(mail, mailbox) && (rule === "needs_reply" || rule === undefined)) day.draftArrivals++;
				if (mail.body.length >= 1300 || (mail.thread_id && box.thread.get(mail.thread_id).n >= 3)) day.briefs++;
				if (lib.arabicText(mail.body)) day.translations++;
			}
		}
		const windows = [...days.keys()].map((end) => ({
			end, days: Array.from({ length: 30 }, (_, i) => days.get(end - 29 + i) ?? empty()),
		}));
		const work = (window) => window.days.reduce((total, day) => total + day.sent + day.people, 0);
		const selected = windows.sort((a, b) => work(b) - work(a) || b.end - a.end)[0];
		return { endingSnapshotDay: selected?.end ?? 0, days: selected?.days ?? Array.from({ length: 30 }, empty) };
	};

	return {
		manifest, brand, env, db, activity, activeMailboxCount: activeMailboxes.size,
		close() { for (const sql of [...dbs, ...r2]) sql.close(); db.close(); },
		ledger(mailbox, thread, owed) {
			const ledger = lib.emptyLedger(mailbox);
			for (const mail of thread) {
				const by = lib.sentByMailbox(mail, mailbox) ? "us" : "them";
				lib.addMessageEvidence(ledger, {
					id: mail.id, at: mail.date, by, body: mail.body, recipient: mail.recipient ?? "", rosterName: null,
					author: { address: lib.parseAddress(mail.sender), name: mail.senderName ?? null,
						company: mail.classification?.company ?? null, role: mail.classification?.role ?? null },
				});
			}
			return { ...ledger, owed, eventSeq: thread.length };
		},
		signatureSamples(mailbox) {
			const owner = manifest.accounts.find(({ email }) => email === mailbox);
			return boxes.get(mailbox)?.sql.prepare(lib.signatureSamplesSql).all(mailbox, owner?.userId ?? null) ?? [];
		},
		/**
		 * How the composer ends a message from this mailbox (routes/mailbox-signature-settings.ts, useComposeSignature): the
		 * stored signature, else one learned from the owner's sent mail, else the default; its closing follows `dir`.
		 */
		signature(box, dir = null) {
			const learned = box.shared ? "" : lib.learnMailboxSignature(this.signatureSamples(box.address), box.address);
			const fallback = learned ? { enabled: true, text: learned } : lib.defaultMailboxSignature({
				address: box.address, fromName: box.name, shared: box.shared, company: lib.SIGNATURE_COMPANY[manifest.brand], logoUrl: "",
			});
			const { signOff, signature } = lib.signatureParts(lib.resolveMailboxSignature(box.signature, fallback), dir);
			return [signOff?.text, signature?.text].filter(Boolean).join("\n");
		},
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
		smallPdf() {
			for (const sql of dbs) {
				for (const { filename, r2_key } of sql.prepare(`SELECT filename, r2_key FROM attachments
					WHERE mimetype='application/pdf' AND size BETWEEN 1 AND 1000000 AND r2_key IS NOT NULL ORDER BY size`).all()) {
					const file = blobPath(r2_key);
					if (file) return { filename, mimetype: "application/pdf", bytes: new Uint8Array(readFileSync(file)).buffer, format: "pdf" };
				}
			}
			return null;
		},
		history,
		thread(email, messageId) {
			const box = boxes.get(email);
			if (!box) return [];
			const fields = "id, subject, sender, sender_name AS senderName, recipient, body, thread_id, message_id, date, folder_id AS folderId, raw_headers AS rawHeaders";
			const anchor = box.sql.prepare("SELECT id, thread_id FROM emails WHERE id = ?").get(messageId);
			if (!anchor) return [];
			return box.sql.prepare(`SELECT ${fields} FROM emails WHERE (thread_id = ? OR id = ?)
				AND folder_id NOT IN ('draft', 'outbox', '_cancelled_outbound') ORDER BY date, id`)
				.all(anchor.thread_id, anchor.id).map((row) => clean(box.sql, row));
		},
		regressionCases(email) {
			return Object.entries(manifest.keys ?? {}).flatMap(([name, entry]) => {
				if (entry.source !== "top-up" || !regressionKeys.has(name)) return [];
				const anchor = entry.emailIds?.[email];
				const thread = anchor ? this.thread(email, anchor) : [];
				return thread.length ? [{ id: thread[0].thread_id ?? thread[0].id, thread, regression: name }] : [];
			});
		},
		cases(email, { complete = false } = {}) {
			const box = boxes.get(email);
			if (!box) return [];
			const { sql, real } = box;
			const fields = "id, subject, sender, sender_name AS senderName, recipient, body, thread_id, message_id, date, folder_id AS folderId, raw_headers AS rawHeaders";
			const rows = sql.prepare(`SELECT ${fields} FROM emails WHERE folder_id NOT IN ('draft','outbox','trash','_cancelled_outbound')
				AND (? OR (folder_id NOT IN ('sent','spam') AND lower(COALESCE(sender,'')) != ?))
				ORDER BY date DESC, id DESC`).all(Number(complete), email);
			const seen = new Set();
			return rows.flatMap((m) => {
				const id = m.thread_id ?? m.id;
				if (seen.has(id) || !real(m) || !clean(sql, m).body) return [];
				seen.add(id);
				const full = m.thread_id ? sql.prepare(`SELECT ${fields} FROM emails
					WHERE thread_id=? ORDER BY date ASC, id ASC`).all(id) : [m];
				const list = full.filter((row) => real(row) && !["draft", "outbox", "_cancelled_outbound"].includes(row.folderId)).map((row) => clean(sql, row));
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
