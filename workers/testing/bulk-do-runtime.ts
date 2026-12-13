import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { Log, LogLevel, Miniflare } from "miniflare";
import { bulkAdmissionFingerprint } from "../lib/bulk-job-admission.ts";

/**
 * A real mailbox Durable Object in local workerd, sending campaigns at `rate` a second to a fake SES (`ses` answers
 * each call; by default every call is accepted). One owner and one mailbox; `rpc` reaches the test entry's routes.
 */
export async function startBulkRuntime(options: { rate: number; ses?: (call: number, body: SesBody) => Response | null | Promise<Response | null> }) {
	const outputDirectory = await mkdtemp(join(tmpdir(), "mail-bulk-runtime-"));
	const bundle = join(outputDirectory, "entry.js");
	await build({
		entryPoints: [new URL("./bulk-do-integration-entry.ts", import.meta.url).pathname],
		outfile: bundle,
		bundle: true,
		format: "esm",
		platform: "neutral",
		conditions: ["workerd", "worker", "browser"],
		mainFields: ["module", "main"],
		external: ["node:*", "cloudflare:*"],
		logLevel: "error",
	});
	let calls = 0;
	const runtime = new Miniflare({
		log: new Log(LogLevel.ERROR),
		workers: [{
			name: "main",
			modules: true,
			script: await readFile(bundle, "utf8"),
			compatibilityDate: "2026-07-14",
			compatibilityFlags: ["nodejs_compat"],
			durableObjects: { MAILBOX: { className: "BulkTestMailboxDO", useSQLite: true } },
			r2Buckets: ["BUCKET"],
			d1Databases: ["DB"],
			kvNamespaces: ["OAUTH_KV"],
			bindings: {
				BRAND: "wiser", FEATURES: [], DOMAINS: "wiserchat.ai", EMAIL_ADDRESSES: [],
				AWS_REGION: "eu-west-2", AWS_ACCESS_KEY_ID: "test", AWS_SECRET_ACCESS_KEY: "test",
				SES_CONFIGURATION_SET: "mail-portal-events", SES_MAX_SEND_RATE: String(options.rate),
				AI_MODEL: "test", AI_CHEAP_MODEL: "test", AI_STRONG_MODEL: "test",
				AI_COST_ALERT_USD: "25", AI_COST_REVIEW_USD: "50", VAPID_SUBJECT: "mailto:test@example.com",
			},
			outboundService: async (request: Request) => {
				const url = new URL(request.url);
				if (!url.hostname.endsWith(".amazonaws.com")) return new Response("blocked", { status: 599 });
				calls += 1;
				const body = await request.json() as SesBody;
				return (await options.ses?.(calls, body)) ?? Response.json({ MessageId: `ses-${calls}` });
			},
		}],
	});

	const database = await runtime.getD1Database("DB", "main");
	for (const statement of [
		"CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL, password_salt TEXT NOT NULL, session_version INTEGER NOT NULL DEFAULT 1, role TEXT NOT NULL DEFAULT 'AGENT', is_active INTEGER NOT NULL DEFAULT 1, mailbox_address TEXT NOT NULL UNIQUE, mcp_token_hash TEXT, recovery_email TEXT, ownership_confirmed_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
		"CREATE TABLE mailboxes (id TEXT PRIMARY KEY, address TEXT NOT NULL UNIQUE, type TEXT NOT NULL, owner_user_id TEXT, is_active INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
		"CREATE TABLE mailbox_memberships (mailbox_id TEXT NOT NULL, user_id TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (mailbox_id, user_id))",
	]) await database.prepare(statement).run();
	const actorUserId = "user-bulk";
	const mailboxId = "campaigns@wiserchat.ai";
	const now = Date.now();
	await database.prepare("INSERT INTO users (id,email,password_hash,password_salt,role,is_active,mailbox_address,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)")
		.bind(actorUserId, "owner@wiserchat.ai", "hash", "salt", "AGENT", 1, mailboxId, now, now).run();
	await database.prepare("INSERT INTO mailboxes (id,address,type,owner_user_id,is_active,created_at,updated_at) VALUES (?,?,?,?,?,?,?)")
		.bind(mailboxId, mailboxId, "PERSONAL", actorUserId, 1, now, now).run();

	const rpc = async <T>(path: string, body: unknown): Promise<T> => {
		const response = await runtime.dispatchFetch(`http://bulk.test${path}?mailbox=${encodeURIComponent(mailboxId)}`, {
			method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
		});
		const text = await response.text();
		assert.equal(response.status, 200, text);
		return JSON.parse(text) as T;
	};

	/** Admit a campaign of `recipients` and start sending it; its job id. */
	const startCampaign = async (recipients: { email: string }[], subject = "Our spring update", text = "Hello {{email}}, here is what changed.") => {
		const operationId = crypto.randomUUID();
		const fingerprint = await bulkAdmissionFingerprint({ actorUserId, subject, text, recipients });
		const reserved = await rpc<{ status: string }>("/reserve", { operationId, actorUserId, fingerprint, total: recipients.length });
		assert.equal(reserved.status, "reserved");
		const admitted = await rpc<{ status: string; jobId: string; total: number }>("/enqueue", {
			operationId, actorUserId, fromEmail: mailboxId, fromName: "Campaigns", subject, text, recipients,
		});
		assert.equal(admitted.status, "accepted", JSON.stringify(admitted));
		await rpc("/alarm", {});
		return admitted.jobId;
	};

	return {
		rpc, startCampaign, actorUserId, mailboxId,
		dispose: async () => {
			await runtime.dispose();
			await rm(outputDirectory, { recursive: true, force: true });
		},
	};
}

export type SesBody = { EmailTags?: { Name: string; Value: string }[]; Destination?: { ToAddresses?: string[] } };
