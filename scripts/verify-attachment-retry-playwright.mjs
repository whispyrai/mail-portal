import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer } from "node:net";
import { constants, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { chromium } from "playwright";

const root = resolve(import.meta.dirname, "..");
const logDirectory = join(root, "script-logs");
const runStamp = new Date().toISOString().replaceAll(":", "-").replaceAll(".", "-");
const logFilePath = join(logDirectory, `attachment-retry-playwright-${runStamp}.log`);
const mailboxId = "playwright-attachment@wiserchat.ai";
const password = "LocalMailPortal!2026";
const playwrightConfigPath = join(
	root,
	"scripts",
	"wrangler-attachment-retry-playwright.jsonc",
);
let interruptedSignal;

mkdirSync(logDirectory, { recursive: true });

function logLine(channel, message) {
	appendFileSync(logFilePath, `${new Date().toISOString()} ${channel} ${message}\n`);
}

function progress(message) {
	console.log(message);
	logLine("PROGRESS", message);
}

function detail(message) {
	logLine("DETAIL", message);
}

function formatFailure(error, indent = "") {
	const primary = error instanceof Error ? error.stack ?? error.message : String(error);
	if (!(error instanceof AggregateError)) return `${indent}${primary}`;
	const nested = error.errors.map((failure, index) =>
		formatFailure(failure, `${indent}  [${index + 1}] `)
	);
	return [`${indent}${primary}`, ...nested].join("\n");
}

function delay(milliseconds) {
	return new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds));
}

function localEnvironment(overrides = {}) {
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

async function freePort() {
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

async function waitForServer(baseUrl, serverProcess) {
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

async function runSetupCommand(command, args, environment, onProcess) {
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

async function within(milliseconds, label, operation) {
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

async function stopServer(serverProcess) {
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

async function authenticate(browser, baseUrl) {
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

const productFindings = [];

function expectProduct(condition, finding) {
	if (condition || productFindings.includes(finding)) return;
	productFindings.push(finding);
	detail(`PRODUCT FINDING ${finding}`);
}

async function openMobileSidebar(page) {
	const nav = page.locator("#mail-navigation");
	for (let attempt = 1; attempt <= 5; attempt += 1) {
		if (await nav.isVisible()) return;
		try {
			await page.getByRole("button", { name: "Mail menu", exact: true }).click({ timeout: 3_000 });
			await nav.waitFor({ timeout: 3_000 });
			return;
		} catch (error) {
			detail(`mobile sidebar hydration attempt ${attempt}: ${error}`);
			await page.waitForTimeout(750);
		}
	}
	throw new Error("Mobile mail menu did not open after client hydration");
}

async function openCompose(page, mobile) {
	const compose = page.getByRole("region", { name: "New Message" });
	for (let attempt = 1; attempt <= 5; attempt += 1) {
		try {
			if (await compose.isVisible()) return compose;
			if (mobile) await openMobileSidebar(page);
			await page.locator("#mail-navigation").getByRole("button", { name: "Compose", exact: true }).click({ timeout: 3_000 });
			await compose.waitFor({ timeout: 3_000 });
			return compose;
		} catch (error) {
			detail(`compose hydration attempt ${attempt}: ${error}`);
			await page.waitForTimeout(750);
		}
	}
	throw new Error("Compose did not open after client hydration");
}

function observeBrowserErrors(page) {
	const events = { consoleErrors: [], pageErrors: [], requestFailures: [] };
	page.on("console", (message) => {
		if (message.type() !== "error") return;
		const text = message.text();
		events.consoleErrors.push(text);
		detail(`browser console error ${text}`);
	});
	page.on("pageerror", (error) => {
		events.pageErrors.push(error.message);
		detail(`browser page error ${error.message}`);
	});
	page.on("requestfailed", (request) => {
		const failure = { url: request.url(), errorText: request.failure()?.errorText ?? "unknown" };
		events.requestFailures.push(failure);
		detail(`browser request failed ${JSON.stringify(failure)}`);
	});
	return events;
}

async function installCommittedResponseLoss(page) {
	const requests = [];
	await page.route("**/attachment-uploads/*", async (route) => {
		const request = route.request();
		if (request.method() !== "PUT") {
			await route.continue();
			return;
		}
		assert.ok(requests.length < 2, "unexpected third attachment upload request");
		const bytes = request.postDataBuffer();
		assert.ok(bytes);
		const upstream = await route.fetch();
		const responseJson = await upstream.json();
		const record = { url: request.url(), method: request.method(), bytes: Buffer.from(bytes), upstreamStatus: upstream.status(), responseJson };
		requests.push(record);
		detail(`intercepted attachment request ${JSON.stringify({ url: record.url, bytes: record.bytes.byteLength, upstreamStatus: record.upstreamStatus, responseJson })}`);
		if (requests.length === 1) {
			assert.equal(upstream.status(), 201);
			await route.abort("connectionreset");
			return;
		}
		await route.fulfill({ response: upstream });
	});
	return requests;
}

async function assertRetryIdentity(requests, expectedBytes) {
	assert.equal(requests.length, 2);
	assert.deepEqual(requests.map((request) => request.method), ["PUT", "PUT"]);
	assert.equal(requests[0].url, requests[1].url);
	assert.deepEqual(requests[0].bytes, expectedBytes);
	assert.deepEqual(requests[1].bytes, expectedBytes);
	assert.deepEqual(requests.map((request) => request.upstreamStatus), [201, 200]);
	const uploadId = new URL(requests[0].url).pathname.split("/").at(-1);
	assert.ok(uploadId);
	assert.deepEqual(requests.map((request) => request.responseJson.uploadId), [uploadId, uploadId]);
	assert.deepEqual(requests.map((request) => request.responseJson.replayed), [false, true]);
	return uploadId;
}

function assertExpectedLostConnection(browserEvents, expectedUrl) {
	assert.deepEqual(browserEvents.pageErrors, []);
	const uploadFailures = browserEvents.requestFailures.filter((failure) => new URL(failure.url).pathname.includes("/attachment-uploads/"));
	assert.deepEqual(uploadFailures, [{ url: expectedUrl, errorText: "net::ERR_CONNECTION_RESET" }]);
	const unexpectedRequestFailures = browserEvents.requestFailures.filter((failure) =>
		!new URL(failure.url).pathname.includes("/attachment-uploads/") && failure.errorText !== "net::ERR_ABORTED");
	assert.deepEqual(unexpectedRequestFailures, []);
	const unexpectedConsoleErrors = browserEvents.consoleErrors.filter((message) =>
		!message.includes("net::ERR_CONNECTION_RESET") && !message.includes("Failed to fetch manifest patches"));
	assert.deepEqual(unexpectedConsoleErrors, []);
}

async function assertVisibleComposeRecovery(compose, row, footerControl, viewport) {
	await row.scrollIntoViewIfNeeded();
	await delay(500);
	const [composeBox, rowBox, footerBox] = await Promise.all([compose.boundingBox(), row.boundingBox(), footerControl.boundingBox()]);
	assert.ok(composeBox && rowBox && footerBox);
	assert.ok(composeBox.x >= 0 && composeBox.y >= 0);
	assert.ok(composeBox.x + composeBox.width <= viewport.width + 1);
	assert.ok(composeBox.y + composeBox.height <= viewport.height + 1);
	assert.ok(rowBox.y >= composeBox.y && rowBox.y + rowBox.height <= footerBox.y, JSON.stringify({ composeBox, rowBox, footerBox }));
}

async function assertNoHorizontalOverflow(page) {
	const geometry = await page.evaluate(() => ({ viewport: window.innerWidth, document: document.scrollingElement?.scrollWidth ?? 0 }));
	assert.ok(geometry.document <= geometry.viewport, JSON.stringify(geometry));
	return geometry;
}

function inboxUrl(baseUrl, folder = "inbox") {
	return `${baseUrl}/mailbox/${encodeURIComponent(mailboxId)}/${folder}`;
}

async function verifyCompose({ context, baseUrl, name, viewport }) {
	const page = await context.newPage();
	page.setDefaultTimeout(12_000);
	const browserEvents = observeBrowserErrors(page);
	const requests = await installCommittedResponseLoss(page);
	const draftBodies = [];
	page.on("request", (request) => {
		if (request.method() === "POST" && new URL(request.url()).pathname.endsWith("/drafts")) draftBodies.push(request.postDataJSON());
	});
	const filename = `compose-${name}-proposal.pdf`;
	const bytes = Buffer.from(`compose attachment bytes for ${name}`);
	try {
		await page.goto(inboxUrl(baseUrl), { waitUntil: "networkidle" });
		const compose = await openCompose(page, name === "mobile");
		await compose.getByLabel("Choose files to attach").setInputFiles({ name: filename, mimeType: "application/pdf", buffer: bytes });
		const retry = compose.getByRole("button", { name: `Retry ${filename}` });
		await retry.waitFor();
		const row = compose.getByRole("listitem").filter({ hasText: filename });
		const blockedSend = compose.getByRole("button", { name: "Fix attachments", exact: true });
		await assertVisibleComposeRecovery(compose, row, blockedSend, viewport);
		assert.equal(await blockedSend.isDisabled(), true);
		await page.screenshot({ path: join(logDirectory, `attachment-retry-${runStamp}-${name}-compose-failure.png`) });

		await retry.click();
		await retry.waitFor({ state: "hidden" });
		const size = row.getByText(`${bytes.length} B`, { exact: true });
		await size.waitFor();
		await assertRetryIdentity(requests, bytes);
		const send = compose.getByRole("button", { name: "Send", exact: true });
		await assertVisibleComposeRecovery(compose, row, send, viewport);
		assert.equal(await send.isEnabled(), true);
		assert.equal(await compose.getByRole("button", { name: "Send later" }).isEnabled(), true);

		// v1 autosaves (no Save draft button): the first save carries the fresh upload, later saves reference it.
		const firstSave = page.waitForResponse((response) => response.request().method() === "POST" && new URL(response.url()).pathname.endsWith("/drafts") && response.request().postDataJSON()?.attachments?.length > 0);
		await compose.getByLabel("Subject", { exact: true }).fill(`Claim scope ${name}`);
		assert.ok([200, 201].includes((await firstSave).status()));
		await compose.getByText("Draft saved", { exact: true }).waitFor();
		const firstWithFile = draftBodies.find((body) => body.attachments?.length > 0);
		assert.equal(firstWithFile?.attachments?.[0]?.kind, "upload");
		const savesBefore = draftBodies.length;
		const secondSave = page.waitForResponse((response) => response.request().method() === "POST" && new URL(response.url()).pathname.endsWith("/drafts"));
		await compose.getByLabel("Subject", { exact: true }).fill(`Claim scope ${name} revised`);
		assert.ok([200, 201].includes((await secondSave).status()));
		const later = draftBodies[savesBefore];
		assert.equal(later?.attachments?.[0]?.kind, "existing");
		assert.equal(typeof later?.attachments?.[0]?.emailId, "string");
		assert.equal(typeof later?.attachments?.[0]?.attachmentId, "string");
		assert.equal(await retry.isVisible(), false);
		assert.equal(await size.isVisible(), true);
		await page.screenshot({ path: join(logDirectory, `attachment-retry-${runStamp}-${name}-compose-success.png`) });
		const geometry = await assertNoHorizontalOverflow(page);
		assertExpectedLostConnection(browserEvents, requests[0].url);
		detail(`${name} compose ${JSON.stringify({ geometry, requests: requests.map((r) => ({ url: r.url, upstreamStatus: r.upstreamStatus })), draftAttachmentKinds: draftBodies.map((body) => body.attachments?.map((item) => item.kind)) })}`);
	} catch (error) {
		detail(`${name} compose diagnostic URL ${page.url()}`);
		detail(`${name} compose diagnostic body ${(await page.locator("body").innerText()).slice(0, 4_000)}`);
		await page.screenshot({ path: join(logDirectory, `attachment-retry-${runStamp}-${name}-compose-diagnostic.png`), fullPage: true });
		throw error;
	} finally {
		await page.close();
	}
}

async function dispatchSyntheticFileEvent(locator, eventType, filename, mimeType) {
	return locator.evaluate((element, input) => {
		const file = new File([`locked ${input.filename}`], input.filename, { type: input.mimeType });
		const transfer = new DataTransfer();
		transfer.items.add(file);
		let event;
		if (input.eventType === "change") {
			Object.defineProperty(element, "files", { configurable: true, value: transfer.files });
			event = new Event("change", { bubbles: true, cancelable: true });
		} else {
			event = new Event(input.eventType, { bubbles: true, cancelable: true });
			Object.defineProperty(event, input.eventType === "paste" ? "clipboardData" : "dataTransfer", { value: transfer });
			if (input.eventType === "drop") Object.defineProperties(event, { clientX: { value: 12 }, clientY: { value: 12 } });
		}
		const dispatched = element.dispatchEvent(event);
		return { defaultPrevented: event.defaultPrevented, dispatched };
	}, { eventType, filename, mimeType });
}

async function assertLockedComposeFileTransfers(compose, uploadRequests, prefix) {
	const attachmentInput = compose.locator('input[aria-label="Choose files to attach"]');
	const inlineImageInput = compose.locator('input[aria-label="Choose images to insert"]');
	const form = compose.locator('form[data-compose-shortcut-surface="primary"]');
	const editor = compose.locator('[aria-label="Message body"]');
	const attachmentList = compose.locator('[role="list"][aria-label="Attachments"]');
	const editorBefore = await editor.innerHTML();
	const uploadCountBefore = uploadRequests.length;

	assert.equal(await attachmentInput.isDisabled(), true);
	assert.equal(await inlineImageInput.isDisabled(), true);
	assert.equal(await compose.locator('button[aria-label="Attach files"]').isDisabled(), true);
	assert.equal(await compose.locator('button[aria-label="Insert image"]').isDisabled(), true);

	await dispatchSyntheticFileEvent(attachmentInput, "change", `${prefix}-picker.pdf`, "application/pdf");
	const transferResults = await Promise.all([
		dispatchSyntheticFileEvent(form, "paste", `${prefix}-outer-paste.pdf`, "application/pdf"),
		dispatchSyntheticFileEvent(form, "drop", `${prefix}-outer-drop.pdf`, "application/pdf"),
		dispatchSyntheticFileEvent(editor, "paste", `${prefix}-editor-paste.png`, "image/png"),
		dispatchSyntheticFileEvent(editor, "drop", `${prefix}-editor-drop.png`, "image/png"),
	]);
	await dispatchSyntheticFileEvent(inlineImageInput, "change", `${prefix}-inline-picker.png`, "image/png");
	await delay(150);

	for (const result of transferResults) {
		assert.equal(result.defaultPrevented, true);
		assert.equal(result.dispatched, false);
	}
	assert.equal(uploadRequests.length, uploadCountBefore);
	assert.equal(await attachmentList.count(), 0);
	assert.equal(await editor.innerHTML(), editorBefore);
	assert.equal(await editor.locator("img").count(), 0);
	assert.equal(await attachmentInput.inputValue(), "");
	assert.equal(await inlineImageInput.inputValue(), "");
}

// The words "attach"/"attachment" are kept out of this draft so the missing-file prompt does not open on Send.
async function seedPersistedCompose(page, baseUrl, name) {
	await page.goto(inboxUrl(baseUrl), { waitUntil: "networkidle" });
	const compose = await openCompose(page, name === "mobile");
	await compose.getByLabel("To", { exact: true }).fill("buyer@example.com");
	await compose.getByLabel("Subject", { exact: true }).fill(`Terminal file lock ${name}`);
	await compose.getByLabel("Message body", { exact: true }).fill("Hello from the file lock verification.");
	await compose.getByText("Draft saved", { exact: true }).waitFor();
	await page.waitForTimeout(500);
	return compose;
}

async function verifyComposeTerminalLock({ context, baseUrl, name, mode }) {
	const page = await context.newPage();
	page.setDefaultTimeout(12_000);
	const uploadRequests = [];
	page.on("request", (request) => {
		if (request.method() === "PUT" && new URL(request.url()).pathname.includes("/attachment-uploads/")) uploadRequests.push(request.url());
	});
	let releaseDraft;
	const draftGate = new Promise((resolveDraft) => { releaseDraft = resolveDraft; });
	let markDraftIntercepted;
	const draftIntercepted = new Promise((resolveDraft) => { markDraftIntercepted = resolveDraft; });
	const draftBodies = [];
	try {
		const compose = await seedPersistedCompose(page, baseUrl, name);
		await page.route("**/drafts", async (route) => {
			if (route.request().method() !== "POST") {
				await route.continue();
				return;
			}
			draftBodies.push(route.request().postDataJSON());
			markDraftIntercepted();
			await draftGate;
			const response = await route.fetch();
			await route.fulfill({ response });
		});
		await compose.getByLabel("Subject", { exact: true }).fill(`Terminal file lock ${name} revised`);

		let sentRequest;
		let sentRequestPromise;
		if (mode === "send") {
			let markSentRequest;
			sentRequestPromise = new Promise((resolveSend) => { markSentRequest = resolveSend; });
			await page.route("**/emails", async (route) => {
				if (route.request().method() !== "POST") {
					await route.continue();
					return;
				}
				sentRequest = route.request();
				await route.fulfill({
					status: 202,
					contentType: "application/json",
					body: JSON.stringify({ deliveryId: `delivery-${name}`, id: `mail-${name}`, status: "queued", undoUntil: new Date(Date.now() + 10_000).toISOString(), scheduledFor: null, replayed: false, outcome: "enqueued" }),
				});
				markSentRequest();
			});
			await compose.getByRole("button", { name: "Send", exact: true }).click();
		} else {
			await compose.getByRole("button", { name: "Close compose" }).click();
			const closeDialog = page.getByRole("dialog").filter({ hasText: "Save Before Closing?" });
			await closeDialog.getByRole("button", { name: "Save and close" }).click();
		}

		await within(12_000, `${mode} draft interception`, draftIntercepted);
		await assertLockedComposeFileTransfers(compose, uploadRequests, `${name}-${mode}`);
		assert.deepEqual(draftBodies[0]?.attachments, []);
		releaseDraft();
		if (sentRequestPromise) {
			await within(12_000, "terminal-lock send request", sentRequestPromise);
			assert.deepEqual(sentRequest.postDataJSON().attachments ?? [], []);
		}
		await compose.waitFor({ state: "hidden" });
		assert.equal(uploadRequests.length, 0);
		detail(`${name} compose ${mode} terminal lock blocked every file ingress path`);
	} catch (error) {
		detail(`${name} terminal lock diagnostic body ${(await page.locator("body").innerText()).slice(0, 4_000)}`);
		await page.screenshot({ path: join(logDirectory, `attachment-retry-${runStamp}-${name}-${mode}-diagnostic.png`) });
		throw error;
	} finally {
		releaseDraft?.();
		await page.unrouteAll({ behavior: "wait" });
		await page.close();
	}
}

// v1 Bulk Send lives in the app at /mailbox/:id/bulk (v1-shape §1 routes, §5).
async function openBulk(page, baseUrl, csv) {
	await page.goto(`${baseUrl}/mailbox/${encodeURIComponent(mailboxId)}/bulk`, { waitUntil: "networkidle" });
	await page.getByLabel("Recipient CSV").setInputFiles({ name: "recipients.csv", mimeType: "text/csv", buffer: Buffer.from(csv) });
	await page.getByLabel("Subject", { exact: true }).waitFor();
}

function bulkFileRow(page, filename) {
	return page.locator("bdi").filter({ hasText: new RegExp(`^${filename.replaceAll(".", "\\.")}$`) }).locator("..");
}

async function verifyBulk({ context, baseUrl, name }) {
	const page = await context.newPage();
	page.setDefaultTimeout(12_000);
	const browserEvents = observeBrowserErrors(page);
	const requests = await installCommittedResponseLoss(page);
	const filename = `bulk-${name}-proposal.pdf`;
	const bytes = Buffer.from(`bulk attachment bytes for ${name}`);
	try {
		await openBulk(page, baseUrl, "email,company\nbuyer@example.com,Acme\n");
		await page.getByLabel("Subject", { exact: true }).fill("Proposal for {{company}}");
		await page.getByLabel("Message", { exact: true }).fill("Hello {{company}}");
		await page.getByText("Proposal for Acme", { exact: true }).locator("visible=true").first().waitFor();
		const send = page.getByRole("button", { name: "Review and send" });
		assert.equal(await send.isEnabled(), true);
		await page.getByLabel("Attachments", { exact: true }).setInputFiles({ name: filename, mimeType: "application/pdf", buffer: bytes });
		const row = bulkFileRow(page, filename);
		await row.getByRole("button", { name: "Remove" }).waitFor();
		await page.waitForFunction(() => !document.body.innerText.includes("Uploading…"));
		assert.equal(await send.isDisabled(), true);
		const failureText = (await row.innerText()).replace(filename, "").replace("Remove", "").trim();
		await page.screenshot({ path: join(logDirectory, `attachment-retry-${runStamp}-${name}-bulk-failure.png`), fullPage: true });
		const retry = row.getByRole("button", { name: /Retry/u });
		const hasRetry = (await retry.count()) > 0;
		expectProduct(hasRetry, `${name}: Bulk Send shows "${failureText}" for a file whose upload response was lost and offers only Remove; there is no Retry (useAttachments.retryAttachment is not wired in app/routes/bulk-send.tsx), so the same upload cannot be recovered`);
		let uploadId;
		if (hasRetry) {
			await retry.click();
			await retry.waitFor({ state: "hidden" });
			uploadId = await assertRetryIdentity(requests, bytes);
		} else {
			// Without Retry the only path is Remove and attach again, which mints a new upload.
			await row.getByRole("button", { name: "Remove" }).click();
			await row.waitFor({ state: "hidden" });
			await page.getByLabel("Attachments", { exact: true }).setInputFiles({ name: filename, mimeType: "application/pdf", buffer: bytes });
			await page.waitForFunction(() => !document.body.innerText.includes("Uploading…"));
			assert.equal(requests.length, 2);
			assert.equal(requests[1].upstreamStatus, 201);
			uploadId = requests[1].responseJson.uploadId;
		}
		assert.equal(await send.isEnabled(), true);
		const reserveRequestPromise = page.waitForRequest((request) => request.method() === "POST" && /\/bulk\/operations\/[^/]+\/reserve$/.test(new URL(request.url()).pathname));
		await send.click();
		const confirm = page.getByRole("alertdialog").filter({ hasText: "Send 1 Email?" });
		await confirm.getByRole("button", { name: "Send emails" }).click();
		const reserveRequest = await reserveRequestPromise;
		const reserveBody = reserveRequest.postDataJSON();
		assert.deepEqual(reserveBody.attachmentUploadIds, [uploadId]);
		detail(`bulk reserve request ${JSON.stringify({ url: reserveRequest.url(), attachmentUploadIds: reserveBody.attachmentUploadIds })}`);
		await page.getByRole("status").filter({ hasText: "queued for delivery" }).waitFor();
		await page.screenshot({ path: join(logDirectory, `attachment-retry-${runStamp}-${name}-bulk-success.png`), fullPage: true });
		const geometry = await assertNoHorizontalOverflow(page);
		assertExpectedLostConnection(browserEvents, requests[0].url);
		detail(`${name} bulk ${JSON.stringify({ geometry, requests: requests.map((r) => ({ url: r.url, upstreamStatus: r.upstreamStatus })) })}`);
	} catch (error) {
		detail(`${name} bulk diagnostic URL ${page.url()}`);
		detail(`${name} bulk diagnostic body ${(await page.locator("body").innerText()).slice(0, 4_000)}`);
		await page.screenshot({ path: join(logDirectory, `attachment-retry-${runStamp}-${name}-bulk-diagnostic.png`), fullPage: true });
		throw error;
	} finally {
		await page.close();
	}
}

async function verifyBulkInFlightRemoval({ context, baseUrl, name }) {
	const page = await context.newPage();
	page.setDefaultTimeout(12_000);
	const browserEvents = observeBrowserErrors(page);
	const filename = `bulk-${name}-stalled.pdf`;
	let interceptedUrl;
	let releaseRoute;
	const routeGate = new Promise((resolveRoute) => { releaseRoute = resolveRoute; });
	await page.route("**/attachment-uploads/*", async (route) => {
		interceptedUrl = route.request().url();
		detail(`intercepted stalled attachment request ${interceptedUrl}`);
		await routeGate;
		await route.abort("connectionreset").catch((error) => detail(`stalled attachment route already ended ${error}`));
	});
	try {
		await openBulk(page, baseUrl, "email\nbuyer@example.com\n");
		await page.getByLabel("Subject", { exact: true }).fill("Stalled upload recovery");
		await page.getByLabel("Message", { exact: true }).fill("Hello");
		const send = page.getByRole("button", { name: "Review and send" });
		assert.equal(await send.isEnabled(), true);
		const interceptedRequest = page.waitForRequest((request) => request.method() === "PUT" && new URL(request.url()).pathname.includes("/attachment-uploads/"), { timeout: 12_000 });
		const uploadStarted = page.getByLabel("Attachments", { exact: true }).setInputFiles({ name: filename, mimeType: "application/pdf", buffer: Buffer.from("stalled attachment") });
		await interceptedRequest;
		const row = bulkFileRow(page, filename);
		await row.getByText("Uploading…", { exact: true }).waitFor();
		assert.equal(await send.isDisabled(), true);
		await page.screenshot({ path: join(logDirectory, `attachment-retry-${runStamp}-${name}-bulk-uploading.png`), fullPage: true });
		await row.getByRole("button", { name: "Remove" }).click();
		await row.waitFor({ state: "hidden" });
		assert.equal(await send.isEnabled(), true);
		releaseRoute();
		await uploadStarted;
		await delay(100);
		assert.equal(await row.count(), 0);
		assert.equal(await send.isEnabled(), true);
		assert.ok(interceptedUrl);
		assert.deepEqual(browserEvents.pageErrors, []);
		assert.equal(browserEvents.requestFailures.length, 1);
		assert.equal(browserEvents.requestFailures[0]?.url, interceptedUrl);
		assert.ok(["net::ERR_ABORTED", "net::ERR_CONNECTION_RESET", "net::ERR_FAILED"].includes(browserEvents.requestFailures[0]?.errorText));
		const unexpectedConsoleErrors = browserEvents.consoleErrors.filter((message) =>
			!message.includes("ERR_ABORTED") && !message.includes("ERR_CONNECTION_RESET") && !message.includes("Failed to fetch manifest patches"));
		assert.deepEqual(unexpectedConsoleErrors, []);
	} finally {
		releaseRoute?.();
		await page.unrouteAll({ behavior: "wait" });
		await page.close();
	}
}

async function verifyOutboundDeliveryActions({ context, baseUrl, name, viewport }) {
	const page = await context.newPage();
	page.setDefaultTimeout(12_000);
	const browserEvents = observeBrowserErrors(page);
	const now = "2026-07-16T08:00:00.000Z";
	const email = (id, subject) => ({
		id, thread_id: `thread-${id}`, folder_id: "outbox", subject, sender: mailboxId, recipient: "recipient@example.com",
		date: now, read: true, starred: false, snippet: "Outbound delivery recovery state", thread_count: 1, thread_unread_count: 0, labels: [],
	});
	const emails = [
		email("outbound-queued", "Queued retry cancellation"),
		email("outbound-failed", "Retryable provider rejection"),
		email("outbound-unknown", "Ambiguous provider acceptance"),
		email("outbound-integrity", "Attachment integrity failure"),
	];
	const delivery = (id, emailId, status, extra = {}) => ({
		id, emailId, mailboxId, status, kind: "compose", createdAt: now, updatedAt: now, availableAt: now, undoUntil: now,
		attemptCount: status === "queued" ? 1 : 2, maxAttempts: 4, ...extra,
	});
	const deliveries = [
		delivery("delivery-queued", "outbound-queued", "retrying", { lastErrorCode: "ses_throttled", lastErrorMessage: "The provider asked us to retry later." }),
		delivery("delivery-failed", "outbound-failed", "failed", { lastErrorCode: "ses_rejected", lastErrorMessage: "The provider rejected this attempt.", failedAt: now }),
		delivery("delivery-unknown", "outbound-unknown", "unknown", { lastErrorCode: "ses_transport_ambiguous", lastErrorMessage: "The provider may already have accepted this email.", unknownAt: now }),
		delivery("delivery-integrity", "outbound-integrity", "failed", { lastErrorCode: "attachment_content_mismatch", lastErrorMessage: "Rebuild this message before sending it again.", failedAt: now }),
	];
	const mutationRequests = [];
	await page.route("**/api/v1/mailboxes/*/emails?*", async (route) => {
		if (route.request().method() !== "GET") {
			await route.continue();
			return;
		}
		await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ emails, totalCount: emails.length }) });
	});
	const handleOutboundRoute = async (route) => {
		const request = route.request();
		const url = new URL(request.url());
		if (request.method() === "GET") {
			await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ deliveries }) });
			return;
		}
		const deliveryId = url.pathname.split("/").at(-2);
		const action = url.pathname.split("/").at(-1);
		mutationRequests.push({ deliveryId, action, body: request.postData() ? request.postDataJSON() : undefined });
		const current = deliveries.find((item) => item.id === deliveryId);
		assert.ok(current);
		if (action === "cancel") Object.assign(current, { status: "failed", failedAt: now, lastErrorCode: "ses_throttled" });
		else Object.assign(current, { status: "retrying", nextAttemptAt: "2026-07-16T08:01:00.000Z" });
		await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ delivery: current, ...(action === "cancel" ? { retryCancellationRestored: true } : {}) }) });
	};
	await page.route("**/api/v1/mailboxes/*/outbound-deliveries*", handleOutboundRoute);
	await page.route("**/api/v1/mailboxes/*/outbound-deliveries/*/*", handleOutboundRoute);
	try {
		await page.goto(inboxUrl(baseUrl, "outbox"), { waitUntil: "networkidle" });
		const row = (id) => page.locator(`[data-email-id="${id}"]`);
		for (const id of emails.map((item) => item.id)) await row(id).waitFor();

		// Outbox rows use the compact labels; the 44 px minimum is gone in v1 (v1-shape §9, law 10.5).
		const rowButton = (id, label) => row(id).locator("button").filter({ hasText: new RegExp(`^${label}$`, "u") });
		const cancel = rowButton("outbound-queued", "Cancel");
		const retry = rowButton("outbound-failed", "Retry");
		const retryUnknown = rowButton("outbound-unknown", "Retry anyway");
		for (const control of [cancel, retry, retryUnknown]) await control.waitFor();
		assert.equal(await row("outbound-integrity").getByRole("button", { name: /retry/i }).count(), 0);
		await row("outbound-integrity").getByText("Rebuild this message before sending it again.", { exact: true }).waitFor({ state: "attached" });
		const initialGeometry = await assertNoHorizontalOverflow(page);
		await page.screenshot({ path: join(logDirectory, `outbound-delivery-${runStamp}-${name}-states.png`), fullPage: true });

		// A mouse user must be able to press the row's delivery action. If the row hides it on hover/focus, record the
		// product bug and drive the button directly so the rest of the recovery contract is still checked.
		const press = async (control, label) => {
			try {
				await control.click({ timeout: 3_000 });
			} catch (error) {
				detail(`${name} outbox ${label} click failed: ${error}`);
				expectProduct(false, `${name}: Outbox delivery actions (Cancel, Retry, Retry anyway) cannot be clicked with a mouse or reached by keyboard: EmailRow hides the trailing slot that holds OutboundDeliveryActions on pointer-fine hover/focus-within (app/components/EmailRow.tsx, "pointer-fine:group-hover:invisible") and the hover-actions layer covers it`);
				await page.mouse.move(0, 0);
				await control.evaluate((element) => element.click());
			}
		};
		await press(cancel, "Cancel");
		await page.getByText("Retry cancelled; previous delivery state restored", { exact: true }).waitFor();
		await press(retry, "Retry");
		await page.getByText("Retrying send", { exact: true }).first().waitFor();
		await press(retryUnknown, "Retry anyway");
		const duplicateRisk = page.getByRole("alertdialog").filter({ hasText: "Retry Anyway?" });
		await duplicateRisk.getByText(/may already have gone out/i).waitFor();
		await duplicateRisk.getByRole("button", { name: "Retry anyway" }).click();
		await duplicateRisk.waitFor({ state: "hidden" });

		assert.deepEqual(mutationRequests, [
			{ deliveryId: "delivery-queued", action: "cancel", body: undefined },
			{ deliveryId: "delivery-failed", action: "retry", body: { acknowledgeDuplicateRisk: false } },
			{ deliveryId: "delivery-unknown", action: "retry", body: { acknowledgeDuplicateRisk: true } },
		]);
		assert.deepEqual(browserEvents.pageErrors, []);
		assert.deepEqual(browserEvents.requestFailures.filter((failure) => failure.errorText !== "net::ERR_ABORTED"), []);
		const unexpectedConsoleErrors = browserEvents.consoleErrors.filter((message) => !message.includes("Failed to fetch manifest patches"));
		assert.deepEqual(unexpectedConsoleErrors, []);
		const finalGeometry = await assertNoHorizontalOverflow(page);
		detail(`${name} outbound delivery controls ${JSON.stringify({ initialGeometry, finalGeometry, mutationRequests, viewport })}`);
	} finally {
		await page.unrouteAll({ behavior: "wait" });
		await page.close();
	}
}

async function verifyViewport({ browser, baseUrl, storageState, name, viewport }) {
	const context = await browser.newContext({ viewport, storageState });
	// Each check opens its own page; a composer left open by the previous check would otherwise come back as the
	// "Your unsent message is here" offer (G4 local copy) and sit over the phone's Send button.
	await context.addInitScript(() => localStorage.removeItem("mail-portal.compose-recovery"));
	try {
		await verifyOutboundDeliveryActions({ context, baseUrl, name, viewport });
		await verifyCompose({ context, baseUrl, name, viewport });
		await verifyComposeTerminalLock({ context, baseUrl, name, mode: "send" });
		await verifyComposeTerminalLock({ context, baseUrl, name, mode: "save-and-close" });
		await verifyBulk({ context, baseUrl, name });
		await verifyBulkInFlightRemoval({ context, baseUrl, name });
	} finally {
		await context.close();
	}
}


async function main() {
	progress("Attachment retry Playwright verification starting");
	progress(`Detailed log: ${logFilePath}`);
	detail(`verification process pid ${process.pid}`);
	let stateDirectory;
	let browser;
	let serverProcess;
	let setupProcess;
	let cleanupInFlight;
	let signalCleanupInFlight;
	let signalCleanupKeepAlive;
	let acquisitionInFlight;
	const unhandledRejections = [];
	const handleUnhandledRejection = (reason) => {
		if (interruptedSignal) {
			detail(`ignored interrupted route rejection: ${reason instanceof Error ? reason.stack : reason}`);
			return;
		}
		unhandledRejections.push(reason);
		detail(`unhandled verification rejection: ${reason instanceof Error ? reason.stack : reason}`);
	};

	const throwIfInterrupted = () => {
		if (interruptedSignal) {
			throw new Error(`Playwright verification interrupted by ${interruptedSignal}`);
		}
	};
	const cleanup = () => {
		if (cleanupInFlight) return cleanupInFlight;
		cleanupInFlight = (async () => {
			const browserToClose = browser;
			const serverToStop = serverProcess;
			const setupToStop = setupProcess;
			const [browserResult, serverResult, setupResult] = await Promise.allSettled([
				browserToClose
					? within(5_000, "Chromium close", browserToClose.close())
					: Promise.resolve(),
				serverToStop ? stopServer(serverToStop) : Promise.resolve(),
				setupToStop ? stopServer(setupToStop) : Promise.resolve(),
			]);
			const failures = [browserResult, serverResult, setupResult]
				.filter((result) => result.status === "rejected")
				.map((result) => result.reason);
			if (browserResult.status === "fulfilled" && browser === browserToClose) browser = undefined;
			if (serverResult.status === "fulfilled" && serverProcess === serverToStop) serverProcess = undefined;
			if (setupResult.status === "fulfilled" && setupProcess === setupToStop) setupProcess = undefined;
			if (stateDirectory && !browser && !serverProcess && !setupProcess) {
				try {
					await rm(stateDirectory, { recursive: true, force: true });
					stateDirectory = undefined;
				} catch (error) {
					failures.push(error);
				}
			}
			if (failures.length > 0) {
				throw new AggregateError(failures, "Playwright verification cleanup failed");
			}
		})().finally(() => {
			cleanupInFlight = undefined;
		});
		return cleanupInFlight;
	};
	const drainCleanup = async () => {
		let lastFailure;
		for (let attempt = 1; attempt <= 3; attempt += 1) {
			try {
				await cleanup();
			} catch (error) {
				lastFailure = error;
			}
			if (!browser && !serverProcess && !setupProcess && !stateDirectory) return;
		}
		throw new AggregateError(
			[
				...(lastFailure ? [lastFailure] : []),
				new Error("Isolated Playwright resources remained after three cleanup attempts"),
			],
			"Playwright verification cleanup drain failed",
		);
	};
	const handleSignal = (signal) => {
		if (signalCleanupInFlight) return;
		interruptedSignal = signal;
		progress(`Interrupted by ${signal}; cleaning up isolated Playwright resources`);
		signalCleanupKeepAlive = setInterval(() => undefined, 1_000);
		signalCleanupInFlight = (async () => {
			if (acquisitionInFlight) {
				await acquisitionInFlight.catch((error) => {
					detail(`resource acquisition ended during ${signal}: ${error instanceof Error ? error.stack : error}`);
				});
			}
			await cleanup();
		})().catch((error) => {
			detail(`signal cleanup attempt failed: ${error instanceof Error ? error.stack : error}`);
		});
	};
	const handleSigint = () => handleSignal("SIGINT");
	const handleSigterm = () => handleSignal("SIGTERM");
	const handleSighup = () => handleSignal("SIGHUP");
	process.on("SIGINT", handleSigint);
	process.on("SIGTERM", handleSigterm);
	process.on("SIGHUP", handleSighup);
	process.on("unhandledRejection", handleUnhandledRejection);

	let verificationFailure;
	let cleanupFailure;
	try {
		throwIfInterrupted();
		stateDirectory = mkdtempSync(join(tmpdir(), "mail-portal-attachment-retry-"));
		throwIfInterrupted();
		const port = Number(process.env.VERIFY_PORT) || (await freePort());
		throwIfInterrupted();
		const baseUrl = `http://127.0.0.1:${port}`;
		progress("[1/5] Preparing an isolated local database");
		await runSetupCommand(
			"npx",
			[
				"wrangler",
				"d1",
				"migrations",
				"apply",
				"DB",
				"--local",
				"--config",
				playwrightConfigPath,
				"--persist-to",
				stateDirectory,
			],
			localEnvironment({
				CI: "1",
				WRANGLER_LOG_PATH: join(logDirectory, `wrangler-attachment-${runStamp}.log`),
			}),
			(process) => {
				setupProcess = process;
			},
		);
		throwIfInterrupted();
		progress("[2/5] Starting an isolated Wiser runtime");
		throwIfInterrupted();
		serverProcess = spawn(
			"npm",
			["exec", "--", "react-router", "dev", "--host", "127.0.0.1", "--port", String(port)],
			{
				cwd: root,
				env: localEnvironment({
					MAIL_PORTAL_PLAYWRIGHT_STATE: stateDirectory,
					MAIL_PORTAL_PLAYWRIGHT_CONFIG: playwrightConfigPath,
					WRANGLER_LOG_PATH: join(logDirectory, `wrangler-attachment-${runStamp}.log`),
				}),
				stdio: ["ignore", "pipe", "pipe"],
				detached: true,
			},
		);
		serverProcess.stdout.on("data", (chunk) => detail(`server stdout ${chunk}`));
		serverProcess.stderr.on("data", (chunk) => detail(`server stderr ${chunk}`));
		throwIfInterrupted();
		await waitForServer(baseUrl, serverProcess);
		throwIfInterrupted();
		const browserAcquisition = chromium.launch({
			headless: true,
			timeout: 15_000,
			handleSIGHUP: false,
			handleSIGINT: false,
			handleSIGTERM: false,
		})
			.then((launchedBrowser) => {
				browser = launchedBrowser;
				return launchedBrowser;
			});
		acquisitionInFlight = browserAcquisition;
		try {
			await browserAcquisition;
		} finally {
			if (acquisitionInFlight === browserAcquisition) acquisitionInFlight = undefined;
		}
		throwIfInterrupted();
		progress("[3/5] Bootstrapping the isolated local session");
		const storageState = await authenticate(browser, baseUrl);
		throwIfInterrupted();
		progress("[4/5] Verifying mobile compose and bulk recovery");
		await verifyViewport({
			browser,
			baseUrl,
			storageState,
			name: "mobile",
			viewport: { width: 390, height: 844 },
		});
		progress("[5/5] Verifying desktop compose and bulk recovery");
		await verifyViewport({
			browser,
			baseUrl,
			storageState,
			name: "desktop",
			viewport: { width: 1440, height: 900 },
		});
	} catch (error) {
		verificationFailure = error;
	} finally {
		try {
			await signalCleanupInFlight;
			await drainCleanup();
			if (interruptedSignal) {
				progress(`Cleanup completed for ${interruptedSignal}`);
			}
		} catch (error) {
			cleanupFailure = error;
		} finally {
			if (signalCleanupKeepAlive) clearInterval(signalCleanupKeepAlive);
			process.removeListener("SIGINT", handleSigint);
			process.removeListener("SIGTERM", handleSigterm);
			process.removeListener("SIGHUP", handleSighup);
			process.removeListener("unhandledRejection", handleUnhandledRejection);
		}
	}
	if (verificationFailure && cleanupFailure) {
		throw new AggregateError(
			[verificationFailure, cleanupFailure],
			"Playwright verification and cleanup both failed",
		);
	}
	if (verificationFailure) throw verificationFailure;
	if (cleanupFailure) throw cleanupFailure;
	throwIfInterrupted();
	if (unhandledRejections.length > 0) {
		throw new AggregateError(
			unhandledRejections,
			"Playwright verification had unhandled asynchronous failures",
		);
	}
	if (productFindings.length > 0) throw new Error(`Product findings:\n- ${productFindings.join("\n- ")}`);
	progress("PASS: compose and bulk attachment retries are exact at both widths");
}

main().catch((error) => {
	detail(formatFailure(error));
	if (interruptedSignal) {
		console.error(`INTERRUPTED: attachment retry Playwright verification stopped safely. See ${logFilePath}`);
		process.exitCode = 128 + constants.signals[interruptedSignal];
		return;
	}
	console.error(`FAIL: attachment retry Playwright verification failed.${productFindings.length ? ` Product findings: ${productFindings.join(" | ")}.` : ""} See ${logFilePath}`);
	process.exitCode = 1;
});
