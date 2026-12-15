// Run log and the isolated local runtime: setup, server, process-group shutdown and sign-in.
import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";

export const root = resolve(import.meta.dirname, "../..");
export const logDirectory = join(root, "script-logs");
export const runStamp = new Date().toISOString().replaceAll(":", "-").replaceAll(".", "-");
export const logFilePath = join(logDirectory, `attachment-retry-playwright-${runStamp}.log`);
export const mailboxId = "playwright-attachment@wiserchat.ai";
const password = "LocalMailPortal!2026";
export const playwrightConfigPath = join(
	root,
	"scripts",
	"wrangler-attachment-retry-playwright.jsonc",
);

function logLine(channel, message) {
	appendFileSync(logFilePath, `${new Date().toISOString()} ${channel} ${message}\n`);
}

export function progress(message) {
	console.log(message);
	logLine("PROGRESS", message);
}

export function detail(message) {
	logLine("DETAIL", message);
}

export function formatFailure(error, indent = "") {
	const primary = error instanceof Error ? error.stack ?? error.message : String(error);
	if (!(error instanceof AggregateError)) return `${indent}${primary}`;
	const nested = error.errors.map((failure, index) =>
		formatFailure(failure, `${indent}  [${index + 1}] `)
	);
	return [`${indent}${primary}`, ...nested].join("\n");
}

export function delay(milliseconds) {
	return new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds));
}

export function localEnvironment(overrides = {}) {
	const inheritedNames = [
		"PATH",
		"HOME",
		"TMPDIR",
		"TMP",
		"TEMP",
		"USER",
		"LOGNAME",
		"SHELL",
		"LANG",
		"LC_ALL",
		"TERM",
		"NO_COLOR",
	];
	const environment = {};
	for (const name of inheritedNames) {
		if (process.env[name]) environment[name] = process.env[name];
	}
	return { ...environment, ...overrides };
}

export async function freePort() {
	const server = createServer();
	await new Promise((resolveListen, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolveListen);
	});
	const address = server.address();
	assert.ok(address && typeof address === "object");
	await new Promise((resolveClose, reject) =>
		server.close((error) => (error ? reject(error) : resolveClose())),
	);
	return address.port;
}

export async function waitForServer(baseUrl, serverProcess) {
	let rejectProcessError;
	const processError = new Promise((_, reject) => { rejectProcessError = reject; });
	const onError = (error) => rejectProcessError(error);
	serverProcess.once("error", onError);
	try {
		await Promise.race([
			processError,
			(async () => {
				const deadline = Date.now() + 45_000;
				while (Date.now() < deadline) {
					if (serverProcess.exitCode !== null || serverProcess.signalCode !== null) {
						throw new Error(
							`Wiser test server exited with ${serverProcess.exitCode ?? serverProcess.signalCode}`,
						);
					}
					try {
						const response = await fetch(`${baseUrl}/login`, {
							signal: AbortSignal.timeout(1_000),
						});
						if (response.ok) return;
					} catch {
						// The isolated local Worker has not bound its loopback port yet.
					}
					await delay(250);
				}
				throw new Error("Wiser test server did not become ready within 45 seconds");
			})(),
		]);
	} finally {
		serverProcess.removeListener("error", onError);
	}
}

export async function runSetupCommand(command, args, environment, onProcess) {
	const child = spawn(command, args, {
		cwd: root,
		env: environment,
		stdio: ["ignore", "pipe", "pipe"],
		detached: true,
	});
	onProcess(child);
	child.stdout.on("data", (chunk) => detail(`setup stdout ${chunk}`));
	child.stderr.on("data", (chunk) => detail(`setup stderr ${chunk}`));
	try {
		const { exitCode, signalCode } = await new Promise((resolveExit, reject) => {
			child.once("error", reject);
			child.once("exit", (code, signal) =>
				resolveExit({ exitCode: code, signalCode: signal }),
			);
		});
		if (exitCode !== 0) {
			throw new Error(
				`${command} ${args.join(" ")} exited with ${exitCode ?? signalCode}`,
			);
		}
	} finally {
		onProcess(undefined);
	}
}

function processGroupExists(processGroupId) {
	try {
		process.kill(-processGroupId, 0);
		return true;
	} catch (error) {
		if (error && typeof error === "object" && error.code === "ESRCH") return false;
		throw error;
	}
}

function signalProcessGroup(processGroupId, signal) {
	try {
		process.kill(-processGroupId, signal);
	} catch (error) {
		if (error && typeof error === "object" && error.code === "ESRCH") return;
		throw error;
	}
}

async function waitForProcessGroupExit(processGroupId, timeoutMilliseconds) {
	const deadline = Date.now() + timeoutMilliseconds;
	while (Date.now() < deadline) {
		if (!processGroupExists(processGroupId)) return true;
		await delay(50);
	}
	return !processGroupExists(processGroupId);
}

async function processGroupMembers(processGroupId) {
	const child = spawn("ps", ["-axo", "pid=,pgid="], {
		env: localEnvironment(),
		stdio: ["ignore", "pipe", "pipe"],
	});
	let stdout = "";
	let stderr = "";
	child.stdout.on("data", (chunk) => { stdout += chunk; });
	child.stderr.on("data", (chunk) => { stderr += chunk; });
	const exitCode = await new Promise((resolveExit, reject) => {
		const timeout = setTimeout(() => {
			child.kill("SIGKILL");
			reject(new Error("Process-group inspection did not finish within 2 seconds"));
		}, 2_000);
		child.once("error", (error) => {
			clearTimeout(timeout);
			reject(error);
		});
		child.once("exit", (code) => {
			clearTimeout(timeout);
			resolveExit(code);
		});
	});
	if (exitCode !== 0) {
		throw new Error(`Process-group inspection failed with ${exitCode}: ${stderr.trim()}`);
	}
	return stdout
		.split("\n")
		.map((line) => line.trim().split(/\s+/).map(Number))
		.filter(([pid, group]) => Number.isInteger(pid) && group === processGroupId)
		.map(([pid]) => pid);
}

function signalProcesses(processIds, signal) {
	for (const processId of processIds) {
		try {
			process.kill(processId, signal);
		} catch (error) {
			if (error && typeof error === "object" && error.code === "ESRCH") continue;
			throw error;
		}
	}
}

async function stopProcessGroupByMembers(processGroupId) {
	let members = await processGroupMembers(processGroupId);
	if (members.length === 0) return;
	signalProcesses(members, "SIGTERM");
	const termDeadline = Date.now() + 5_000;
	while (Date.now() < termDeadline) {
		members = await processGroupMembers(processGroupId);
		if (members.length === 0) return;
		await delay(50);
	}
	signalProcesses(members, "SIGKILL");
	const killDeadline = Date.now() + 5_000;
	while (Date.now() < killDeadline) {
		members = await processGroupMembers(processGroupId);
		if (members.length === 0) return;
		await delay(50);
	}
	throw new Error(
		`Wiser test server process group ${processGroupId} retained members ${members.join(", ")}`,
	);
}

export async function within(milliseconds, label, operation) {
	let timeout;
	try {
		return await Promise.race([
			operation,
			new Promise((_, reject) => {
				timeout = setTimeout(
					() => reject(new Error(`${label} did not finish within ${milliseconds} ms`)),
					milliseconds,
				);
			}),
		]);
	} finally {
		if (timeout) clearTimeout(timeout);
	}
}

export async function stopServer(serverProcess) {
	if (!serverProcess.pid) return;
	try {
		if (!processGroupExists(serverProcess.pid)) return;
	} catch (error) {
		if (!(error && typeof error === "object" && error.code === "EPERM")) throw error;
		// Sandbox policy can deny negative-PID probes on macOS. Enumerate the
		// exact process group and signal every member, then prove none remain.
		await stopProcessGroupByMembers(serverProcess.pid);
		return;
	}
	signalProcessGroup(serverProcess.pid, "SIGTERM");
	if (await waitForProcessGroupExit(serverProcess.pid, 5_000)) return;
	signalProcessGroup(serverProcess.pid, "SIGKILL");
	if (!(await waitForProcessGroupExit(serverProcess.pid, 5_000))) {
		throw new Error(`Wiser test server process group ${serverProcess.pid} did not stop`);
	}
}

export async function authenticate(browser, baseUrl) {
	const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
	const page = await context.newPage();
	await page.goto(`${baseUrl}/login`, { waitUntil: "domcontentloaded" });
	await page.getByLabel("Email").fill(mailboxId);
	await page.getByLabel("Password").fill(password);
	await page.getByRole("button", { name: "Sign in" }).click();
	await page.waitForURL((url) => url.pathname === "/inbox", { timeout: 20_000 });
	const storageState = await context.storageState();
	await context.close();
	return storageState;
}
