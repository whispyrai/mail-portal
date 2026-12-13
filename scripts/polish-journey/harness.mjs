// Run log, results and the isolated local runtime the polish journey drives.
import { appendFileSync, mkdirSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";

export const root = resolve(import.meta.dirname, "../..");
export const artifactDirectory = join(root, "script-logs");
export const runStamp = new Date().toISOString().replaceAll(":", "-").replaceAll(".", "-");
export const logFilePath = join(artifactDirectory, `polish-journey-${runStamp}.log`);
export const resultsPath = join(artifactDirectory, `polish-journey-${runStamp}-results.json`);
export const wranglerLogPath = join(artifactDirectory, `wrangler-polish-journey-${runStamp}.log`);
export const configPath = join(root, "scripts", "wrangler-email-body-playwright.jsonc");
export const mailboxId = "playwright-email-body@wiserchat.ai";
const password = "LocalMailPortal!2026";

mkdirSync(artifactDirectory, { recursive: true });

export const findings = [];

function logLine(channel, message) {
	appendFileSync(logFilePath, `${new Date().toISOString()} ${channel} ${message}\n`);
}
export function progress(message) {
	console.log(message);
	logLine("PROGRESS", message);
}
export function detail(message) {
	logLine("DETAIL", String(message));
}
export function record(item, viewport, status, note, shots = []) {
	findings.push({ item, viewport, status, note, shots });
	const line = `[${status}] ${item} @${viewport}: ${note}`;
	console.log(line);
	logLine("RESULT", line);
}
export function formatFailure(error) {
	return error instanceof Error ? (error.stack ?? error.message) : String(error);
}
export function delay(ms) {
	return new Promise((r) => setTimeout(r, ms));
}
export async function pollValue(readValue, accept, label, timeoutMs = 15_000) {
	const deadline = Date.now() + timeoutMs;
	let value;
	while (Date.now() < deadline) {
		value = await readValue();
		if (accept(value)) return value;
		await delay(100);
	}
	throw new Error(
		`${label} never reached the expected state; last: ${
			value !== null && typeof value === "object" ? JSON.stringify(value) : String(value)
		}`,
	);
}

export function localEnvironment(overrides = {}) {
	const environment = {};
	for (const name of [
		"PATH", "HOME", "TMPDIR", "TMP", "TEMP", "USER", "LOGNAME",
		"SHELL", "LANG", "LC_ALL", "TERM", "NO_COLOR",
	]) {
		if (process.env[name]) environment[name] = process.env[name];
	}
	return { ...environment, ...overrides };
}

export async function freePort() {
	const server = createServer();
	await new Promise((res, rej) => {
		server.once("error", rej);
		server.listen(0, "127.0.0.1", res);
	});
	const address = server.address();
	await new Promise((res, rej) => server.close((e) => (e ? rej(e) : res())));
	return address.port;
}

export async function runSetupCommand(args, environment) {
	const child = spawn("npx", args, { cwd: root, env: environment, stdio: ["ignore", "pipe", "pipe"] });
	child.stdout.on("data", (c) => detail(`setup stdout ${c}`));
	child.stderr.on("data", (c) => detail(`setup stderr ${c}`));
	const result = await new Promise((res, rej) => {
		child.once("error", rej);
		child.once("exit", (code, signal) => res({ code, signal }));
	});
	if (result.code !== 0) throw new Error(`Database setup exited with ${result.code ?? result.signal}`);
}

export async function waitForServer(baseUrl, serverProcess) {
	const deadline = Date.now() + 90_000;
	while (Date.now() < deadline) {
		if (serverProcess.exitCode !== null || serverProcess.signalCode !== null) {
			throw new Error(`Wiser test server exited with ${serverProcess.exitCode ?? serverProcess.signalCode}`);
		}
		try {
			const response = await fetch(`${baseUrl}/login`, { signal: AbortSignal.timeout(1_500) });
			if (response.ok) return;
		} catch {
			// not bound yet
		}
		await delay(250);
	}
	throw new Error("Wiser test server did not become ready within 90 seconds");
}

export async function stopServer(serverProcess) {
	if (!serverProcess?.pid || serverProcess.exitCode !== null) return;
	try {
		process.kill(-serverProcess.pid, "SIGTERM");
	} catch (error) {
		if (error?.code === "ESRCH") return;
		serverProcess.kill("SIGTERM");
	}
	const deadline = Date.now() + 5_000;
	while (Date.now() < deadline && serverProcess.exitCode === null) await delay(50);
	if (serverProcess.exitCode !== null) return;
	try {
		process.kill(-serverProcess.pid, "SIGKILL");
	} catch (error) {
		if (error?.code !== "ESRCH") serverProcess.kill("SIGKILL");
	}
}

export async function authenticate(browser, baseUrl) {
	const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
	const page = await context.newPage();
	await page.goto(`${baseUrl}/login`, { waitUntil: "domcontentloaded" });
	await page.getByLabel("Email").fill(mailboxId);
	await page.getByLabel("Password").fill(password);
	await page.getByRole("button", { name: "Sign in" }).click();
	await page.waitForURL((url) => url.pathname === "/inbox", { timeout: 30_000 });
	const state = await context.storageState();
	await context.close();
	return state;
}
