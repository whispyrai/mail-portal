// Run log, product findings, the isolated local runtime and the page assertions the email-body scenarios share.
import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";

export const root = resolve(import.meta.dirname, "../..");
export const artifactDirectory = join(root, "script-logs");
export const runStamp = new Date().toISOString().replaceAll(":", "-").replaceAll(".", "-");
export const logFilePath = join(artifactDirectory, `email-body-playwright-${runStamp}.log`);
export const wranglerLogPath = join(artifactDirectory, `wrangler-email-body-${runStamp}.log`);
export const configPath = join(root, "scripts", "wrangler-email-body-playwright.jsonc");
export const mailboxId = "playwright-email-body@wiserchat.ai";
const password = "LocalMailPortal!2026";

export const productFindings = [];

export function expectProduct(condition, finding) {
	if (condition || productFindings.includes(finding)) return;
	productFindings.push(finding);
	detail(`PRODUCT FINDING ${finding}`);
}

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

export function formatFailure(error) {
	return error instanceof Error ? error.stack ?? error.message : String(error);
}

export function delay(milliseconds) {
	return new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds));
}

/** Rendered state of one image inside the email frame, hidden ones included. */
export function imageBox(frame, alt) {
	return frame.locator(`img[alt="${alt}"]`).evaluate((image) => ({
		display: getComputedStyle(image).display,
		height: image.getBoundingClientRect().height,
	}));
}

export function deferred() {
	let resolvePromise;
	const promise = new Promise((resolve) => {
		resolvePromise = resolve;
	});
	return { promise, resolve: resolvePromise };
}

export async function pollValue(readValue, acceptValue, label, timeoutMilliseconds = 15_000) {
	const deadline = Date.now() + timeoutMilliseconds;
	let value;
	while (Date.now() < deadline) {
		value = await readValue();
		if (acceptValue(value)) return value;
		await delay(50);
	}
	throw new Error(
		`${label} did not reach the expected state; last value: ${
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
	await new Promise((resolveListen, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolveListen);
	});
	const address = server.address();
	assert.ok(address && typeof address === "object");
	await new Promise((resolveClose, reject) =>
		server.close((error) => error ? reject(error) : resolveClose()),
	);
	return address.port;
}

export async function runSetupCommand(args, environment) {
	const child = spawn("npx", args, {
		cwd: root,
		env: environment,
		stdio: ["ignore", "pipe", "pipe"],
	});
	child.stdout.on("data", (chunk) => detail(`setup stdout ${chunk}`));
	child.stderr.on("data", (chunk) => detail(`setup stderr ${chunk}`));
	const result = await new Promise((resolveExit, reject) => {
		child.once("error", reject);
		child.once("exit", (exitCode, signalCode) => resolveExit({ exitCode, signalCode }));
	});
	if (result.exitCode !== 0) {
		throw new Error(`Database setup exited with ${result.exitCode ?? result.signalCode}`);
	}
}

export async function waitForServer(baseUrl, serverProcess) {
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
			// The isolated local runtime has not bound its port yet.
		}
		await delay(250);
	}
	throw new Error("Wiser test server did not become ready within 45 seconds");
}

export async function stopServer(serverProcess) {
	if (!serverProcess?.pid || serverProcess.exitCode !== null) return;
	try {
		process.kill(-serverProcess.pid, "SIGTERM");
	} catch (error) {
		if (error && typeof error === "object" && error.code === "ESRCH") return;
		serverProcess.kill("SIGTERM");
	}
	const deadline = Date.now() + 5_000;
	while (Date.now() < deadline && serverProcess.exitCode === null) await delay(50);
	if (serverProcess.exitCode !== null) return;
	try {
		process.kill(-serverProcess.pid, "SIGKILL");
	} catch (error) {
		if (!(error && typeof error === "object" && error.code === "ESRCH")) {
			serverProcess.kill("SIGKILL");
		}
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

export function observeBrowser(page, scenario) {
	page.on("console", (message) => {
		if (message.type() === "error") detail(`${scenario} console error ${message.text()}`);
	});
	page.on("pageerror", (error) => detail(`${scenario} page error ${formatFailure(error)}`));
}

export async function captureDiagnostic(page, name, scenario, error) {
	detail(`${name} ${scenario} failed at ${page.url()}: ${formatFailure(error)}`);
	detail(`${name} ${scenario} body ${(await page.locator("body").innerText()).slice(0, 6_000)}`);
	await page.screenshot({
		path: join(artifactDirectory, `email-body-${runStamp}-${name}-${scenario}-diagnostic.png`),
		fullPage: true,
	});
}

export async function assertNoHorizontalOverflow(page) {
	const geometry = await page.evaluate(() => ({
		viewport: window.innerWidth,
		document: document.scrollingElement?.scrollWidth ?? 0,
	}));
	assert.ok(geometry.document <= geometry.viewport, JSON.stringify(geometry));
}

export async function assertAuthoritativeIframe(page, messageId, expectedBody, forbiddenPreview) {
	const iframe = page
		.locator(`[data-conversation-message-id="${messageId}"]`)
		.locator('iframe[aria-label="Email content"]');
	await iframe.waitFor();
	const srcdoc = await pollValue(
		() => iframe.getAttribute("srcdoc"),
		(value) => typeof value === "string" && value.includes(expectedBody),
		`authoritative body for ${messageId}`,
	);
	assert.match(srcdoc, new RegExp(expectedBody));
	assert.doesNotMatch(srcdoc, new RegExp(forbiddenPreview));
}
