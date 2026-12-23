import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const harnessRepo = resolve(import.meta.dirname, "../../..");

/**
 * A user-level WebKit (no root for its system libraries) keeps them, and Mesa's EGL vendor file, in ~/climb/webkit-libs;
 * when they are there, Playwright is pointed at them and its host check is skipped. Call before launching WebKit.
 */
export function useLocalWebkitLibraries() {
	const egl = join(homedir(), "climb/webkit-libs/root/usr/share/glvnd/egl_vendor.d");
	if (!existsSync(egl)) return;
	process.env.PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS ??= "1";
	process.env.__EGL_VENDOR_LIBRARY_DIRS ??= egl;
}

export const repo = resolve(process.env.CLIMB_GATES_SOURCE ?? harnessRepo);
export const work = process.env.CLIMB_GATES_WORK ?? join(homedir(), "climb/mail/gates");
/** First app port; a builder running gates beside another sets its own range. */
export const portBase = Number(process.env.CLIMB_GATES_PORT ?? 5321);
/** The two ports that build the fixture and large-mailbox templates. */
export const templatePort = Number(process.env.CLIMB_GATES_TEMPLATE_PORT ?? 5338);
export const tree = join(work, "tree");
export const brand = process.env.CLIMB_BRAND ?? "wiser";
const brandEnv = new Function(`return (${readFileSync(join(repo, "wrangler.jsonc"), "utf8")})`)().env[brand];
/** The brand's mail domain, for the addresses a local world makes. */
export const domain = brandEnv.vars.DOMAINS.split(",")[0].trim();
export const admin = { email: `gates-admin@${domain}`, password: "GatesLocal!2026" };
const configPath = join(work, "wrangler.gates.jsonc");
const treeSkip = new Set(["node_modules", "build", ".git", "script-logs", "graft", ".wrangler", ".react-router", ".playwright-mcp", ".vite"]);

export const delay = (ms) => new Promise((done) => setTimeout(done, ms));

export function run(command, args, { cwd = repo, env = {}, timeout = 600_000, quiet = true } = {}) {
	return new Promise((done, fail) => {
		const child = spawn(command, args, { cwd, env: { ...process.env, CI: "1", ...env }, stdio: ["ignore", "pipe", "pipe"] });
		let output = "";
		const take = (chunk) => {
			output += chunk;
			if (!quiet) process.stderr.write(chunk);
		};
		child.stdout.on("data", take);
		child.stderr.on("data", take);
		const timer = setTimeout(() => child.kill("SIGKILL"), timeout);
		child.once("error", fail);
		child.once("exit", (code) => {
			clearTimeout(timer);
			done({ code, output });
		});
	});
}

function sourceHash() {
	const hash = createHash("sha256");
	const walk = (dir) => {
		for (const name of readdirSync(dir).sort()) {
			if (treeSkip.has(name)) continue;
			const path = join(dir, name);
			const info = statSync(path);
			if (info.isDirectory()) walk(path);
			else hash.update(`${path}:${info.size}:${info.mtimeMs}\n`);
		}
	};
	for (const entry of ["app", "workers", "shared", "public", "migrations", "package-lock.json", "vite.config.ts", "wrangler.jsonc", "react-router.config.ts"]) {
		const path = join(repo, entry);
		if (statSync(path).isDirectory()) walk(path);
		else hash.update(`${path}:${statSync(path).mtimeMs}\n`);
	}
	return hash.digest("hex").slice(0, 16);
}

function configText() {
	const env = brandEnv;
	const config = {
		name: env.name,
		compatibility_date: "2025-11-28",
		main: join(tree, "workers/app.ts"),
		compatibility_flags: ["nodejs_compat"],
		vars: {
			...env.vars,
			AWS_REGION: "local-gates-1",
			AWS_ACCESS_KEY_ID: "local-gates-no-remote-access",
			AWS_SECRET_ACCESS_KEY: "local-gates-no-remote-access",
			SES_EVENT_WEBHOOK_SECRET: "local-gates-webhook-secret",
			CREDENTIAL_RECOVERY_PAYLOAD_KEY_V1: Buffer.alloc(32, 7).toString("base64"),
			JWT_SECRET: "local-climb-gates-jwt-secret-2026-only-not-production",
			ADMIN_BOOTSTRAP_EMAIL: admin.email,
			ACCOUNT_RECOVERY_DIRECTORY: "{}",
			VAPID_PUBLIC_KEY: "",
			VAPID_PRIVATE_KEY: "",
			EMERGENCY_FORWARD_DESTINATION: "gates-emergency@example.invalid",
		},
		d1_databases: env.d1_databases.map((db) => ({ ...db, migrations_dir: join(tree, "migrations") })),
		r2_buckets: process.env.CLIMB_GATES_REAL_SNAPSHOT ? env.r2_buckets : env.r2_buckets.map(({ binding }) => ({ binding, bucket_name: `gates-${binding.toLowerCase().replaceAll("_", "-")}` })),
		kv_namespaces: env.kv_namespaces,
		queues: env.queues,
		durable_objects: env.durable_objects,
		migrations: env.migrations,
	};
	return JSON.stringify(config, null, "\t");
}

/**
 * A private copy of the working tree, so checks never race other writers of the repo.
 * node_modules is a symlink, or with `hardlinked` a hard-linked copy (the dev server refuses files outside its root).
 */
export async function copyRepo(dest, { hardlinked = false } = {}) {
	rmSync(dest, { recursive: true, force: true });
	mkdirSync(dest, { recursive: true });
	for (const name of readdirSync(repo)) {
		if (!treeSkip.has(name)) cpSync(join(repo, name), join(dest, name), { recursive: true });
	}
	if (!hardlinked) return symlinkSync(join(repo, "node_modules"), join(dest, "node_modules"));
	const result = await run("cp", ["-al", join(repo, "node_modules"), join(dest, "node_modules")]);
	if (result.code !== 0) throw new Error(`node_modules link copy failed: ${result.output}`);
	// The dev server rewrites its dependency cache in place; a shared inode would rewrite the repo's.
	rmSync(join(dest, "node_modules/.vite"), { recursive: true, force: true });
}

/** Copy the working tree aside and build it once per source state, so gates never race other writers of build/. */
export async function ensureBuild(log = () => {}) {
	const config = configText();
	const key = createHash("sha256").update(sourceHash() + config).digest("hex").slice(0, 16);
	const stamp = join(work, "build.key");
	if (existsSync(stamp) && readFileSync(stamp, "utf8") === key && existsSync(join(tree, "build/server/index.js"))) return { key, cached: true };
	log(`building production bundle (${key})`);
	await copyRepo(tree);
	writeFileSync(configPath, config);
	const started = Date.now();
	const result = await run("npx", ["react-router", "build"], { cwd: tree, env: { MAIL_PORTAL_PLAYWRIGHT_CONFIG: configPath } });
	if (result.code !== 0) throw new Error(`build failed:\n${result.output.slice(-3000)}`);
	writeFileSync(stamp, key);
	return { key, cached: false, ms: Date.now() - started };
}

export async function migrate(stateDir) {
	const result = await run("npx", ["wrangler", "d1", "migrations", "apply", "DB", "--local", "--config", configPath, "--persist-to", stateDir], { cwd: tree });
	if (result.code !== 0) throw new Error(`migrations failed:\n${result.output.slice(-2000)}`);
}

const files = (dir) => readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));

/** The fake SES: accepts every send unless a gate installs its own answer. Nothing else leaves the Worker. */
export function fakeOutbound() {
	const sends = [];
	const blocked = [];
	const fake = {
		sends,
		blocked,
		answer: () => Response.json({ MessageId: `local-${sends.length}` }),
		async service(request) {
			const url = new URL(request.url);
			if (!url.hostname.endsWith(".amazonaws.com") || !url.pathname.endsWith("/outbound-emails")) {
				blocked.push(`${request.method} ${url.origin}${url.pathname}`);
				return new Response("blocked by climb gates", { status: 599 });
			}
			const body = JSON.parse(await request.text());
			const tags = Object.fromEntries((body.EmailTags ?? []).map((tag) => [tag.Name, tag.Value]));
			const send = { at: Date.now(), tags, deliveryId: tags.DeliveryId ?? null, attemptId: tags.AttemptId ?? null };
			sends.push(send);
			return fake.answer(send, request);
		},
	};
	return fake;
}

/** Serve the production build (build/server) in workerd with persisted state on 127.0.0.1:<port>. */
export async function startApp({ stateDir, port, outbound = fakeOutbound(), aiProxy, snapshotJwtSecret, snapshotBuckets, bindings }) {
	const { unstable_getMiniflareWorkerOptions } = await import("wrangler");
	const { Miniflare, Log, LogLevel, Response: MiniflareResponse } = await import("miniflare");
	globalThis.Response ??= MiniflareResponse;
	const server = join(tree, "build/server");
	const { workerOptions } = unstable_getMiniflareWorkerOptions(join(server, "wrangler.json"), undefined, {});
	const entry = join(server, "index.js");
	const lines = [];
	const mf = new Miniflare({
		log: new (class extends Log {
			log(message) { lines.push(message); }
		})(LogLevel.INFO),
		host: "127.0.0.1",
		port,
		defaultPersistRoot: join(stateDir, "v3"),
		unsafeTriggerHandlers: true,
		handleStructuredLogs: ({ level, message }) => {
			lines.push(`[${level}] ${message}`);
		},
		handleRuntimeStdio: (stdout, stderr) => {
			stdout.on("data", (chunk) => {
				lines.push(String(chunk));
			});
			stderr.on("data", (chunk) => {
				lines.push(String(chunk));
			});
		},
		workers: [{
			...workerOptions,
			name: JSON.parse(readFileSync(join(server, "wrangler.json"), "utf8")).name,
			modulesRoot: server,
			modules: [entry, ...files(server).filter((path) => path.endsWith(".js") && path !== entry)].map((path) => ({ type: "ESModule", path })),
			outboundService: (request) => outbound.service(request),
			bindings: { ...workerOptions.bindings, ...(snapshotJwtSecret ? { JWT_SECRET: snapshotJwtSecret } : {}), ...bindings },
			...(snapshotBuckets ? { r2Buckets: snapshotBuckets } : {}),
			...(aiProxy ? { ai: { binding: "AI", remoteProxyConnectionString: new URL(aiProxy) } } : {}),
		}],
	});
	const url = await mf.ready;
	const baseUrl = url.origin;
	return {
		baseUrl,
		mf,
		outbound,
		log: () => lines.join("\n"),
		stop: async () => {
			writeFileSync(join(work, `app-${port}.log`), lines.join("\n"));
			await mf.dispose();
		},
	};
}

/** Sign in through the real form and return the session cookie header. */
export async function sessionCookie(baseUrl, { email, password } = admin) {
	const response = await fetch(`${baseUrl}/login`, {
		method: "POST",
		redirect: "manual",
		headers: { "content-type": "application/x-www-form-urlencoded", origin: baseUrl },
		body: new URLSearchParams({ email, password }),
	});
	const cookies = response.headers.getSetCookie().map((line) => line.split(";")[0]);
	if (!cookies.length) throw new Error(`sign-in failed: ${response.status} ${await response.text()}`);
	return cookies.join("; ");
}

export async function api(baseUrl, cookie, path, { method = "GET", body } = {}) {
	const send = () => fetch(`${baseUrl}${path}`, {
		method,
		headers: { cookie, origin: baseUrl, ...(body === undefined ? {} : { "content-type": "application/json" }) },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	// A kept-alive socket workerd closed while a slow request ran resets before the request reaches the Worker. A
	// browser sends an idempotent request again on a fresh connection then (RFC 9110 9.2.2), and so does this.
	const response = await send().catch((error) => {
		if (method !== "GET" || error.cause?.code !== "ECONNRESET") throw error;
		return send();
	});
	const text = await response.text();
	if (!response.ok) throw new Error(`${method} ${path} -> ${response.status} ${text.slice(0, 300)}`);
	return text ? JSON.parse(text) : null;
}

/** Deliver one raw RFC 5322 message through the Worker's real email handler. */
export async function deliver(baseUrl, { from, to, raw }) {
	const response = await fetch(`${baseUrl}/cdn-cgi/handler/email?${new URLSearchParams({ from, to })}`, { method: "POST", body: raw });
	if (!response.ok) throw new Error(`email handler -> ${response.status} ${(await response.text()).slice(0, 300)}`);
}
