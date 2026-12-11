import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { Log, LogLevel, Miniflare } from "miniflare";
import { bulkAdmissionFingerprint } from "../workers/lib/bulk-job-admission.ts";

const RECIPIENTS = 10_000;
// Below what local workerd sustains (about 24 ms a send), so the configured rate is the bottleneck, as SES is in
// production, and the ETA can be held to account. It runs for minutes, so it lives outside `npm test`:
// `npm run test:workerd:bulk-unlimited`.
const RATE = 25;

type Progress = {
	status: string;
	total: number;
	sent: number;
	queued: number;
	failed: number;
	unconfirmed: number;
	etaAt: string | null;
	ratePerSecond: number;
};

test(
	"10,000 recipients are accepted with an ETA, never refused, and each reaches SES exactly once",
	{ timeout: 900_000 },
	async () => {
		const outputDirectory = await mkdtemp(join(tmpdir(), "mail-bulk-unlimited-"));
		let runtime: Miniflare | undefined;
		try {
			const bundle = join(outputDirectory, "entry.js");
			await build({
				entryPoints: ["workers/testing/bulk-do-integration-entry.ts"],
				outfile: bundle,
				bundle: true,
				format: "esm",
				platform: "neutral",
				conditions: ["workerd", "worker", "browser"],
				mainFields: ["module", "main"],
				external: ["node:*", "cloudflare:*"],
				logLevel: "error",
			});
			// The fake SES: every accepted call is one message out. Every 1,500th call is throttled first, the way SES
			// answers when the account's rate is exceeded, so the throttle path is part of the count.
			let calls = 0;
			let throttled = 0;
			const accepted = new Map<string, number>();
			const recipients = new Set<string>();
			runtime = new Miniflare({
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
						SES_CONFIGURATION_SET: "mail-portal-events", SES_MAX_SEND_RATE: String(RATE),
						AI_MODEL: "test", AI_CHEAP_MODEL: "test", AI_STRONG_MODEL: "test",
						AI_COST_ALERT_USD: "25", AI_COST_REVIEW_USD: "50", VAPID_SUBJECT: "mailto:test@example.com",
					},
					outboundService: async (request: Request) => {
						const url = new URL(request.url);
						if (!url.hostname.endsWith(".amazonaws.com")) return new Response("blocked", { status: 599 });
						calls += 1;
						if (calls % 1_500 === 0) {
							throttled += 1;
							return Response.json({ message: "Maximum sending rate exceeded." }, { status: 429 });
						}
						const body = await request.json() as { EmailTags?: { Name: string; Value: string }[]; Destination?: { ToAddresses?: string[] } };
						const delivery = body.EmailTags?.find((tag) => tag.Name === "DeliveryId")?.Value ?? "missing";
						accepted.set(delivery, (accepted.get(delivery) ?? 0) + 1);
						for (const address of body.Destination?.ToAddresses ?? []) recipients.add(address);
						return Response.json({ MessageId: `ses-${calls}` });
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
				const response = await runtime!.dispatchFetch(`http://bulk.test${path}?mailbox=${encodeURIComponent(mailboxId)}`, {
					method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
				});
				const text = await response.text();
				assert.equal(response.status, 200, text);
				return JSON.parse(text) as T;
			};

			const operationId = crypto.randomUUID();
			const list = Array.from({ length: RECIPIENTS }, (_, index) => ({ email: `person-${index}@partner.example` }));
			const subject = "Our spring update";
			const text = "Hello {{email}}, here is what changed.";
			const fingerprint = await bulkAdmissionFingerprint({ actorUserId, subject, text, recipients: list });
			const reserved = await rpc<{ status: string }>("/reserve", { operationId, actorUserId, fingerprint, total: RECIPIENTS });
			assert.equal(reserved.status, "reserved");
			const admitted = await rpc<{ status: string; jobId: string; total: number }>("/enqueue", {
				operationId, actorUserId, fromEmail: mailboxId, fromName: "Campaigns", subject, text, recipients: list,
			});
			assert.equal(admitted.status, "accepted", JSON.stringify(admitted));
			assert.equal(admitted.total, RECIPIENTS);

			const progress = () => rpc<Progress>("/job", { jobId: admitted.jobId });
			const scheduled = await progress();
			assert.equal(scheduled.total, RECIPIENTS);
			assert.equal(scheduled.ratePerSecond, RATE);
			assert.ok(scheduled.etaAt, "an accepted campaign carries an ETA");
			const eta = Date.parse(scheduled.etaAt!) - Date.now();
			assert.ok(eta > 0 && eta <= (RECIPIENTS / RATE) * 1_000 + 2_000, `ETA ${eta} ms is the queue at ${RATE}/s`);
			const promised = Date.parse(scheduled.etaAt!);

			await rpc("/alarm", {});
			const deadline = promised + 120_000;
			let state = scheduled;
			while (Date.now() < deadline) {
				state = await progress();
				if (state.queued === 0) break;
				await new Promise((resolve) => setTimeout(resolve, 500));
			}
			assert.deepEqual(
				{ status: state.status, sent: state.sent, failed: state.failed, unconfirmed: state.unconfirmed, queued: state.queued, etaAt: state.etaAt },
				{ status: "done", sent: RECIPIENTS, failed: 0, unconfirmed: 0, queued: 0, etaAt: null },
			);
			// SES throttles a few calls along the way; each pause is at most a second or two past the promise.
			assert.ok(Date.now() <= promised + 30_000, `done ${Math.round((Date.now() - promised) / 1_000)} s after the ETA it gave`);
			assert.ok(throttled >= 5, `SES throttled ${throttled} calls along the way`);
			assert.equal(accepted.size, RECIPIENTS, "every recipient's delivery reached SES");
			assert.deepEqual([...accepted.values()].filter((count) => count !== 1), [], "no delivery was accepted twice");
			assert.equal(recipients.size, RECIPIENTS);
		} finally {
			await runtime?.dispose();
			await rm(outputDirectory, { recursive: true, force: true });
		}
	},
);
