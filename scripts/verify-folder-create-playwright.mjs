import assert from "node:assert/strict";
import { appendFileSync, mkdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { constants, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { chromium } from "playwright";

const root = resolve(import.meta.dirname, "..");
const logDirectory = join(root, "script-logs");
const runStamp = new Date().toISOString().replaceAll(":", "-").replaceAll(".", "-");
const logFilePath = join(logDirectory, `folder-create-playwright-${runStamp}.log`);
const mailboxId = "playwright-folder-create@wiserchat.ai";
const password = "LocalMailPortal!2026";
const playwrightConfigPath = join(root, "scripts", "wrangler-folder-create-playwright.jsonc");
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
	const deadline = Date.now() + 45_000;
	while (Date.now() < deadline) {
		if (serverProcess.exitCode !== null || serverProcess.signalCode !== null) {
			throw new Error(
				`Wiser test server exited with ${serverProcess.exitCode ?? serverProcess.signalCode}`,
			);
		}
		try {
			const remaining = deadline - Date.now();
			const response = await fetch(`${baseUrl}/login`, {
				signal: AbortSignal.timeout(Math.max(1, Math.min(1_000, remaining))),
			});
			if (response.ok) return;
		} catch {
			// The server has not bound its port yet.
		}
		await delay(250);
	}
	throw new Error("Wiser test server did not become ready within 45 seconds");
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

function deferred() {
  let release;
  const promise = new Promise((resolvePromise) => {
    release = resolvePromise;
  });
  return { promise, release: (value) => release(value) };
}

function processGroupExists(processGroupId) {
  try {
    process.kill(-processGroupId, 0);
    return true;
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ESRCH")
      return false;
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

async function stopServer(serverProcess) {
  if (!serverProcess.pid || !processGroupExists(serverProcess.pid)) return;
  signalProcessGroup(serverProcess.pid, "SIGTERM");
  if (await waitForProcessGroupExit(serverProcess.pid, 5_000)) return;
  signalProcessGroup(serverProcess.pid, "SIGKILL");
  if (!(await waitForProcessGroupExit(serverProcess.pid, 5_000))) {
    throw new Error(
      `Wiser test server process group ${serverProcess.pid} did not stop`);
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
	if (condition) return;
	productFindings.push(finding);
	detail(`PRODUCT FINDING ${finding}`);
}

function navigation(page) {
	return page.locator("#mail-navigation");
}

async function openMobileSidebar(page) {
	const nav = navigation(page);
	for (let attempt = 1; attempt <= 5; attempt += 1) {
		if (await nav.isVisible()) return;
		try {
			await page.getByRole("button", { name: "Mail menu", exact: true }).click({ timeout: 3_000 });
			await nav.waitFor({ timeout: 3_000 });
			await page.waitForTimeout(300);
			if (await nav.isVisible()) return;
		} catch (error) {
			detail(`mobile sidebar hydration attempt ${attempt}: ${error}`);
		}
		await page.waitForTimeout(750);
	}
	throw new Error("Mobile mail menu did not remain open after client hydration");
}

async function openSidebarDialog(page, viewportName, buttonName, dialogName) {
	if (viewportName === "mobile") await openMobileSidebar(page);
	const dialog = page.getByRole("dialog", { name: dialogName });
	for (let attempt = 1; attempt <= 5; attempt += 1) {
		if (await dialog.isVisible()) return dialog;
		try {
			await navigation(page).getByRole("button", { name: buttonName, exact: true }).click({ timeout: 3_000 });
			await dialog.waitFor({ timeout: 3_000 });
			return dialog;
		} catch (error) {
			detail(`${dialogName} dialog hydration attempt ${attempt}: ${error}`);
		}
		await page.waitForTimeout(750);
	}
	throw new Error(`${dialogName} dialog did not open after client hydration`);
}

const openFolderDialog = (page, viewportName) => openSidebarDialog(page, viewportName, "Folder", "New Folder");
const openLabelsDialog = (page, viewportName) => openSidebarDialog(page, viewportName, "Labels", "Manage mailbox labels");

async function pickColor(page, dialog, viewportName, colorLabel) {
	if (viewportName === "mobile") {
		await dialog.locator("label").filter({ hasText: "Color" }).getByRole("button").first().click();
		await page.getByRole("dialog", { name: "Color" }).getByRole("button", { name: colorLabel, exact: true }).click();
		return;
	}
	await colorControl(dialog, viewportName).click();
	await page.getByRole("option", { name: colorLabel, exact: true }).click();
}

function colorControl(dialog, viewportName) {
	return viewportName === "mobile"
		? dialog.locator("label").filter({ hasText: "Color" }).getByRole("button").first()
		: dialog.getByLabel("Color").first();
}

async function assertPendingDialogLocked({ page, dialog, viewport, primary, secondary }) {
	const box = await dialog.boundingBox();
	assert.ok(box);
	assert.ok(box.x >= 0 && box.y >= 0);
	assert.ok(box.x + box.width <= viewport.width);
	assert.ok(box.y + box.height <= viewport.height);
	assert.equal(await primary.isDisabled(), true);
	assert.equal(await secondary.isDisabled(), true);
	await page.keyboard.press("Escape");
	assert.equal(await dialog.isVisible(), true);
	const outside = box.x > 4
		? { x: 2, y: Math.min(viewport.height - 2, box.y + box.height / 2) }
		: box.y > 4
			? { x: Math.min(viewport.width - 2, box.x + box.width / 2), y: 2 }
			: { x: viewport.width - 2, y: viewport.height - 2 };
	await page.mouse.click(outside.x, outside.y);
	assert.equal(await dialog.isVisible(), true);
	const geometry = await page.evaluate(() => ({ viewport: window.innerWidth, document: document.scrollingElement?.scrollWidth ?? 0 }));
	detail(`pending dialog geometry ${JSON.stringify({ box, viewport, geometry, outside })}`);
	assert.ok(geometry.document <= geometry.viewport, JSON.stringify(geometry));
	return box;
}

async function fullWidthOnPhone(actions, dialogBox) {
	for (const action of actions) {
		const box = await action.boundingBox();
		if (!box || box.width < dialogBox.width - 80) return false;
	}
	return true;
}

async function responseJson(response) {
	assert.ok(response.ok(), `${response.status()} ${await response.text()}`);
	return response.json();
}

async function mutateThroughApi(page, url, method, data) {
	const origin = new URL(page.url()).origin;
	const response = await page.request.fetch(url, { method, headers: { Origin: origin, Referer: page.url() }, ...(data === undefined ? {} : { data }) });
	assert.ok(response.ok(), `${method} ${url}: ${response.status()} ${await response.text()}`);
	return response.status() === 204 ? undefined : response.json();
}

function foldersUrl(page) {
	return `${new URL(page.url()).origin}/api/v1/mailboxes/${encodeURIComponent(mailboxId)}/folders`;
}

function labelsUrl(page) {
	return `${new URL(page.url()).origin}/api/v1/mailboxes/${encodeURIComponent(mailboxId)}/labels`;
}

// A create whose response is lost must say so (it may have committed) rather than show a raw network error.
const UNCONFIRMED = /couldn.t confirm/iu;

async function verifyFolderReplay(page, viewportName) {
	const viewport = page.viewportSize();
	const folderName = `Client Projects ${viewportName}`;
	const gates = [deferred(), deferred()];
	const committed = [deferred(), deferred()];
	const requests = [];
	let folderReads = 0;
	const pattern = `**/api/v1/mailboxes/${mailboxId}/folders`;
	const handler = async (route) => {
		const request = route.request();
		if (request.method() === "GET") folderReads += 1;
		if (request.method() !== "POST") {
			await route.continue();
			return;
		}
		const upstream = await route.fetch();
		const json = await upstream.json();
		const index = requests.length;
		requests.push({ body: request.postDataJSON(), status: upstream.status(), json });
		committed[index]?.release();
		await gates[index]?.promise;
		if (index === 0) {
			await route.abort("connectionreset");
			return;
		}
		await route.fulfill({ response: upstream });
	};
	await page.route(pattern, handler);
	try {
		const dialog = await openFolderDialog(page, viewportName);
		const input = dialog.getByLabel("Folder name");
		const create = dialog.getByRole("button", { name: "Create folder" });
		const cancel = dialog.getByRole("button", { name: "Cancel" });
		await input.fill(folderName);
		await create.click();
		await committed[0].promise;
		const pendingBox = await assertPendingDialogLocked({ page, dialog, viewport, primary: create, secondary: cancel });
		gates[0].release();
		const failure = dialog.getByRole("alert");
		await failure.waitFor();
		const failureText = (await failure.innerText()).trim();
		expectProduct(UNCONFIRMED.test(failureText), `${viewportName}: New Folder shows "${failureText}" after a lost create response; it should say the create could not be confirmed and that Create again recovers it (folder may already exist)`);
		assert.equal(await dialog.isVisible(), true);
		assert.equal(await input.inputValue(), folderName);
		assert.equal(await create.isEnabled(), true);
		if (viewportName === "mobile") {
			expectProduct(await fullWidthOnPhone([create, cancel], pendingBox), "mobile: New Folder actions are not full width on the phone (v1-shape §10: phone primary actions run full width)");
		}
		await page.screenshot({ path: join(logDirectory, `folder-create-${runStamp}-${viewportName}-failure.png`), fullPage: true });
		await create.click();
		await committed[1].promise;
		assert.equal(await create.isDisabled(), true);
		gates[1].release();
		await dialog.waitFor({ state: "hidden" });
		if (viewportName === "mobile") await openMobileSidebar(page);
		const folderLink = navigation(page).getByRole("link", { name: folderName, exact: true });
		await folderLink.waitFor();
		assert.equal(await folderLink.count(), 1);
		const list = await responseJson(await page.request.get(foldersUrl(page)));
		assert.equal(list.filter((folder) => folder.name === folderName).length, 1);
		assert.equal(list.filter((folder) => folder.id === requests[0].json.id).length, 1);
		assert.deepEqual(requests.map((request) => request.status), [201, 200]);
		assert.deepEqual(requests.map((request) => request.json.replayed), [false, true]);
		assert.equal(requests[1].json.id, requests[0].json.id);
		assert.deepEqual(requests[1].body, requests[0].body);
		assert.equal(requests[0].body.name, folderName);
		assert.match(requests[0].body.operationId, /^[0-9a-f-]{36}$/iu);
		assert.ok(folderReads >= 1, `Expected the folder list to refetch, received ${folderReads}`);
		await page.screenshot({ path: join(logDirectory, `folder-create-${runStamp}-${viewportName}-success.png`), fullPage: true });
		detail(`${viewportName} folder replay ${JSON.stringify({ requests, folderReads })}`);
	} finally {
		await page.unroute(pattern, handler);
	}
}

async function verifyFolderLifecycle(page, viewportName) {
	const originalName = `Folder lifecycle ${viewportName}`;
	const replacementName = `${originalName} replacement`;
	const mode = viewportName === "mobile" ? "superseded" : "unavailable";
	const pattern = `**/api/v1/mailboxes/${mailboxId}/folders`;
	const committed = deferred();
	const releaseAbort = deferred();
	const requests = [];
	const handler = async (route) => {
		const request = route.request();
		if (request.method() !== "POST") {
			await route.continue();
			return;
		}
		const upstream = await route.fetch();
		const json = await upstream.json();
		requests.push({ body: request.postDataJSON(), status: upstream.status(), json });
		if (requests.length === 1) {
			committed.release(json);
			await releaseAbort.promise;
			await route.abort("connectionreset");
			return;
		}
		await route.fulfill({ response: upstream });
	};
	await page.route(pattern, handler);
	try {
		const dialog = await openFolderDialog(page, viewportName);
		const input = dialog.getByLabel("Folder name");
		const create = dialog.getByRole("button", { name: "Create folder" });
		await input.fill(originalName);
		await create.click();
		const resource = await committed.promise;
		const resourceUrl = `${foldersUrl(page)}/${encodeURIComponent(resource.id)}`;
		if (mode === "superseded") await mutateThroughApi(page, resourceUrl, "PUT", { name: `${originalName} renamed` });
		else await mutateThroughApi(page, resourceUrl, "DELETE");
		releaseAbort.release();
		await dialog.getByRole("alert").waitFor();
		await create.click();
		await dialog.getByRole("alert").filter({ hasText: mode === "superseded" ? "later changed" : "later deleted" }).waitFor();
		assert.equal(await input.inputValue(), originalName);
		const list = await responseJson(await page.request.get(foldersUrl(page)));
		const original = list.filter((folder) => folder.id === resource.id);
		if (mode === "superseded") {
			assert.equal(original.length, 1);
			assert.equal(original[0].name, `${originalName} renamed`);
		} else {
			assert.equal(original.length, 0);
		}
		assert.equal(list.filter((folder) => folder.name === originalName).length, 0);
		await input.fill(replacementName);
		await create.click();
		await dialog.waitFor({ state: "hidden" });
		if (viewportName === "mobile") await openMobileSidebar(page);
		await navigation(page).getByRole("link", { name: replacementName, exact: true }).waitFor();
		assert.deepEqual(requests.map((request) => request.status), [201, 409, 201]);
		assert.equal(requests[1].json.code, `creation_${mode}`);
		assert.deepEqual(requests[1].body, requests[0].body);
		assert.notEqual(requests[2].body.operationId, requests[0].body.operationId);
		assert.equal(requests[2].body.name, replacementName);
	} finally {
		await page.unroute(pattern, handler);
	}
}

async function verifyLabelReplay(page, viewportName) {
	const labelName = `Recovery label ${viewportName}`;
	const viewport = page.viewportSize();
	const gates = [deferred(), deferred()];
	const committed = [deferred(), deferred()];
	const requests = [];
	const pattern = `**/api/v1/mailboxes/${mailboxId}/labels`;
	const handler = async (route) => {
		const request = route.request();
		if (request.method() !== "POST") {
			await route.continue();
			return;
		}
		const upstream = await route.fetch();
		const json = await upstream.json();
		const index = requests.length;
		requests.push({ body: request.postDataJSON(), status: upstream.status(), json });
		committed[index]?.release();
		await gates[index]?.promise;
		if (index === 0) {
			await route.abort("connectionreset");
			return;
		}
		await route.fulfill({ response: upstream });
	};
	await page.route(pattern, handler);
	try {
		const dialog = await openLabelsDialog(page, viewportName);
		const input = dialog.getByLabel("New label");
		const color = colorControl(dialog, viewportName);
		await input.fill(labelName);
		await pickColor(page, dialog, viewportName, "Purple");
		await dialog.getByRole("button", { name: "Create" }).click();
		await committed[0].promise;
		const pendingCreate = dialog.getByRole("button", { name: "Creating" });
		const done = dialog.getByRole("button", { name: "Done" });
		await pendingCreate.waitFor();
		assert.equal(await input.isDisabled(), true);
		assert.equal(await color.isDisabled(), true);
		const pendingBox = await assertPendingDialogLocked({ page, dialog, viewport, primary: pendingCreate, secondary: done });
		if (viewportName === "mobile") assert.ok(await fullWidthOnPhone([pendingCreate, done], pendingBox), "label dialog actions are full width on the phone");
		gates[0].release();
		await dialog.getByRole("alert").filter({ hasText: UNCONFIRMED }).waitFor();
		assert.equal(await input.inputValue(), labelName);
		// Whitespace-only edits keep the same create intent, so the retry still recovers the original.
		await input.fill(`  ${labelName.replace(" ", "   ")}  `);
		await dialog.getByRole("alert").filter({ hasText: UNCONFIRMED }).waitFor();
		await page.screenshot({ path: join(logDirectory, `label-create-${runStamp}-${viewportName}-failure.png`), fullPage: true });
		await dialog.getByRole("button", { name: "Create" }).click();
		await committed[1].promise;
		gates[1].release();
		await page.getByText(`Recovered ${labelName}`).waitFor();
		const editorName = dialog.locator(`input[value="${labelName}"]`);
		await editorName.waitFor();
		assert.equal(await editorName.count(), 1);
		const list = await responseJson(await page.request.get(labelsUrl(page)));
		assert.equal(list.labels.filter((label) => label.id === requests[0].json.label.id && label.name === labelName).length, 1);
		await done.click();
		await dialog.waitFor({ state: "hidden" });
		assert.deepEqual(requests.map((request) => request.status), [201, 200]);
		assert.deepEqual(requests.map((request) => request.json.replayed), [false, true]);
		assert.equal(requests[1].json.label.id, requests[0].json.label.id);
		assert.deepEqual(requests[1].body, requests[0].body);
		assert.equal(requests[0].body.name, labelName);
		assert.equal(requests[0].body.color, "purple");
		await page.screenshot({ path: join(logDirectory, `label-create-${runStamp}-${viewportName}-success.png`), fullPage: true });
	} finally {
		await page.unroute(pattern, handler);
	}
}

async function verifyLabelLifecycle(page, viewportName) {
	const originalName = `Label lifecycle ${viewportName}`;
	const replacementName = `${originalName} replacement`;
	const mode = viewportName === "mobile" ? "unavailable" : "superseded";
	const pattern = `**/api/v1/mailboxes/${mailboxId}/labels`;
	const committed = deferred();
	const releaseAbort = deferred();
	const requests = [];
	const handler = async (route) => {
		const request = route.request();
		if (request.method() !== "POST") {
			await route.continue();
			return;
		}
		const upstream = await route.fetch();
		const json = await upstream.json();
		requests.push({ body: request.postDataJSON(), status: upstream.status(), json });
		if (requests.length === 1) {
			committed.release(json);
			await releaseAbort.promise;
			await route.abort("connectionreset");
			return;
		}
		await route.fulfill({ response: upstream });
	};
	await page.route(pattern, handler);
	try {
		const dialog = await openLabelsDialog(page, viewportName);
		const input = dialog.getByLabel("New label");
		await input.fill(originalName);
		await dialog.getByRole("button", { name: "Create" }).click();
		const resource = await committed.promise;
		const resourceUrl = `${labelsUrl(page)}/${encodeURIComponent(resource.label.id)}`;
		if (mode === "superseded") await mutateThroughApi(page, resourceUrl, "PUT", { name: `${originalName} renamed`, color: resource.label.color });
		else await mutateThroughApi(page, resourceUrl, "DELETE");
		releaseAbort.release();
		await dialog.getByRole("alert").filter({ hasText: UNCONFIRMED }).waitFor();
		await dialog.getByRole("button", { name: "Create" }).click();
		await dialog.getByRole("alert").filter({ hasText: mode === "superseded" ? "later changed" : "later deleted" }).waitFor();
		assert.equal(await input.inputValue(), originalName);
		const list = await responseJson(await page.request.get(labelsUrl(page)));
		const original = list.labels.filter((label) => label.id === resource.label.id);
		if (mode === "superseded") {
			assert.equal(original.length, 1);
			assert.equal(original[0].name, `${originalName} renamed`);
		} else {
			assert.equal(original.length, 0);
		}
		assert.equal(list.labels.filter((label) => label.name === originalName).length, 0);
		await input.fill(replacementName);
		await dialog.getByRole("button", { name: "Create" }).click();
		await page.getByText(`Created ${replacementName}`).waitFor();
		assert.deepEqual(requests.map((request) => request.status), [201, 409, 201]);
		assert.equal(requests[1].json.code, `creation_${mode}`);
		assert.deepEqual(requests[1].body, requests[0].body);
		assert.notEqual(requests[2].body.operationId, requests[0].body.operationId);
		await dialog.getByRole("button", { name: "Done" }).click();
		await dialog.waitFor({ state: "hidden" });
	} finally {
		await page.unroute(pattern, handler);
	}
}

async function verifyAutomationDryRunReplay(page, viewportName) {
	const ruleName = `Dry-run recovery ${viewportName}`;
	const definition = { schemaVersion: 1, name: ruleName, match: "all", conditions: [{ kind: "every_incoming" }], actions: [{ kind: "star" }], stopProcessing: false };
	const origin = new URL(page.url()).origin;
	const automationBase = `${origin}/api/v1/mailboxes/${encodeURIComponent(mailboxId)}`;
	const rules = await responseJson(await page.request.get(`${automationBase}/automation-rules`));
	const created = await mutateThroughApi(page, `${automationBase}/automation-rules`, "POST", { definition, expectedOrderRevision: rules.orderRevision });
	const routePattern = "**/api/v1/mailboxes/*/automation-rules/dry-run";
	const gates = [deferred(), deferred()];
	const committed = [deferred(), deferred()];
	const requests = [];
	const handler = async (route) => {
		const request = route.request();
		if (request.method() !== "POST") {
			await route.continue();
			return;
		}
		const upstream = await route.fetch();
		const json = await upstream.json();
		const index = requests.length;
		requests.push({ body: request.postDataJSON(), status: upstream.status(), json });
		committed[index]?.release();
		await gates[index]?.promise;
		if (index === 0) {
			await route.abort("connectionreset");
			return;
		}
		await route.fulfill({ response: upstream });
	};
	await page.route(routePattern, handler);
	try {
		// v1: Automations live under Settings → Rules.
		await page.goto(`${origin}/settings/rules`, { waitUntil: "networkidle" });
		await page.getByRole("heading", { name: "Automations" }).waitFor();
		const ruleRow = page.locator("li").filter({ hasText: ruleName }).first();
		await ruleRow.getByRole("button", { name: "Edit" }).click();
		const editor = page.getByLabel(`Edit ${ruleName}`);
		await editor.waitFor();
		const testButton = editor.getByRole("button", { name: "Test" });
		const closeButton = editor.getByRole("button", { name: "Close rule editor" });
		const cancelButton = editor.getByRole("button", { name: "Cancel" });
		const ruleNameInput = editor.getByLabel("Rule name");
		const runHistoryTab = page.locator('button[role="tab"]').filter({ hasText: "Run history" });

		await testButton.click();
		await committed[0].promise;
		assert.equal(await testButton.isDisabled(), true);
		assert.equal(await closeButton.isDisabled(), true);
		assert.equal(await cancelButton.isDisabled(), true);
		assert.equal(await ruleNameInput.isDisabled(), true);
		if (viewportName === "desktop") assert.equal(await runHistoryTab.isDisabled(), true);
		gates[0].release();
		const failureAlert = editor.getByRole("alert").filter({ hasText: "couldn’t confirm whether the test finished" });
		await failureAlert.waitFor();
		await failureAlert.scrollIntoViewIfNeeded();
		assert.equal(await editor.isVisible(), true);
		await page.waitForFunction(() => document.activeElement?.textContent?.trim() === "Test");
		await page.screenshot({ path: join(logDirectory, `automation-dry-run-${runStamp}-${viewportName}-failure.png`), fullPage: true });

		await testButton.click();
		await committed[1].promise;
		assert.equal(await closeButton.isDisabled(), true);
		assert.equal(await cancelButton.isDisabled(), true);
		gates[1].release();
		await editor.getByText("Recovered the completed test. No duplicate history was added.").waitFor();
		await page.waitForFunction(() => document.activeElement?.textContent?.trim() === "Test");
		assert.equal(await editor.getByRole("alert").filter({ hasText: "couldn’t confirm" }).count(), 0);
		assert.equal(requests.length, 2);
		assert.deepEqual(requests.map((request) => request.status), [201, 200]);
		assert.deepEqual(requests.map((request) => request.json.replayed), [false, true]);
		assert.deepEqual(requests[1].body, requests[0].body);
		assert.match(requests[0].body.operationId, /^[0-9a-f-]{36}$/iu);
		assert.equal(requests[0].body.ruleId, created.rule.id);
		assert.equal(requests[0].body.ruleVersion, created.rule.draftVersion);

		await editor.getByText("Version and test history").click();
		const recentTests = editor.getByRole("heading", { name: "Recent tests" }).locator("..");
		await recentTests.getByText("0 of 0 matched", { exact: false }).waitFor();
		assert.equal(await recentTests.locator("li").count(), 1);
		const geometry = await page.evaluate(() => ({ viewport: window.innerWidth, document: document.scrollingElement?.scrollWidth ?? 0 }));
		assert.ok(geometry.document <= geometry.viewport, JSON.stringify(geometry));
		await page.screenshot({ path: join(logDirectory, `automation-dry-run-${runStamp}-${viewportName}-success.png`), fullPage: true });
		detail(`${viewportName} automation dry-run ${JSON.stringify({ requests, geometry })}`);
	} finally {
		await page.unroute(routePattern, handler);
	}
}

async function verifyViewport({ browser, baseUrl, storageState, name, viewport }) {
	const context = await browser.newContext({ viewport, storageState });
	const page = await context.newPage();
	page.setDefaultTimeout(10_000);
	const consoleErrors = [];
	const pageErrors = [];
	const requestFailures = [];
	page.on("console", (message) => {
		if (message.type() === "error") consoleErrors.push(message.text());
	});
	page.on("pageerror", (error) => pageErrors.push(error.message));
	page.on("requestfailed", (request) => requestFailures.push({ url: request.url(), errorText: request.failure()?.errorText ?? "" }));
	try {
		await page.goto(`${baseUrl}/mailbox/${encodeURIComponent(mailboxId)}/inbox`, { waitUntil: "networkidle" });
		await page.waitForTimeout(1_000);
		await verifyFolderReplay(page, name);
		await verifyFolderLifecycle(page, name);
		await verifyLabelReplay(page, name);
		await verifyLabelLifecycle(page, name);
		await verifyAutomationDryRunReplay(page, name);

		assert.deepEqual(pageErrors, []);
		const expected = (message) =>
			message.startsWith("Mutation failed:") ||
			message === "Failed to load resource: the server responded with a status of 409 (Conflict)" ||
			message === "Failed to load resource: net::ERR_CONNECTION_RESET" ||
			message.includes("Failed to fetch manifest patches");
		assert.deepEqual(consoleErrors.filter((message) => !expected(message)), []);
		const resetRequestFailures = requestFailures.filter((failure) => failure.errorText.includes("ERR_CONNECTION_RESET"));
		const navigationCancellations = requestFailures.filter((failure) => failure.errorText.includes("ERR_ABORTED"));
		assert.equal(resetRequestFailures.length + navigationCancellations.length, requestFailures.length, JSON.stringify(requestFailures));
		assert.deepEqual(
			resetRequestFailures.map((failure) => decodeURIComponent(new URL(failure.url).pathname)).sort(),
			[
				`/api/v1/mailboxes/${mailboxId}/folders`,
				`/api/v1/mailboxes/${mailboxId}/folders`,
				`/api/v1/mailboxes/${mailboxId}/labels`,
				`/api/v1/mailboxes/${mailboxId}/labels`,
				`/api/v1/mailboxes/${mailboxId}/automation-rules/dry-run`,
			].sort(),
		);
		const geometry = await page.evaluate(() => ({ viewport: window.innerWidth, document: document.scrollingElement?.scrollWidth ?? 0 }));
		assert.ok(geometry.document <= geometry.viewport, JSON.stringify(geometry));
		detail(`${name} ${JSON.stringify({ geometry, requestFailures, consoleErrors })}`);
	} catch (error) {
		detail(`${name} diagnostic error ${error instanceof Error ? error.stack : error}`);
		detail(`${name} diagnostic URL ${page.url()}`);
		detail(`${name} diagnostic body ${(await page.locator("body").innerText()).slice(0, 4_000)}`);
		await page.screenshot({ path: join(logDirectory, `folder-create-${runStamp}-${name}-diagnostic.png`), fullPage: true });
		throw error;
	} finally {
		await page.unrouteAll({ behavior: "ignoreErrors" });
		await context.close();
	}
}


async function main() {
  progress("Resource creation and Automation dry-run replay verification starting");
  progress(`Detailed log: ${logFilePath}`);
	let stateDirectory;
	let browser;
	let serverProcess;
	let setupProcess;
	let cleanupInFlight;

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
			browser = undefined;
			serverProcess = undefined;
			setupProcess = undefined;

			const [browserResult, serverResult, setupResult] = await Promise.allSettled([
				browserToClose ? browserToClose.close() : Promise.resolve(),
				serverToStop ? stopServer(serverToStop) : Promise.resolve(),
				setupToStop ? stopServer(setupToStop) : Promise.resolve(),
			]);
			const failures = [browserResult, serverResult, setupResult]
				.filter((result) => result.status === "rejected")
				.map((result) => result.reason);
			const processGroupsStopped =
				serverResult.status === "fulfilled" && setupResult.status === "fulfilled";
			if (
				stateDirectory &&
				processGroupsStopped &&
				!serverProcess &&
				!setupProcess
			) {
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
		const failures = [];
		do {
			try {
				await cleanup();
			} catch (error) {
				failures.push(error);
			}
		} while (browser || serverProcess || setupProcess);
		if (failures.length > 0) {
			throw new AggregateError(failures, "Playwright verification cleanup drain failed");
		}
	};
	const handleSignal = (signal) => {
		if (interruptedSignal) return;
		interruptedSignal = signal;
		detail(`received ${signal}; cleaning up isolated Playwright resources`);
		void drainCleanup().catch((error) =>
			detail(`signal cleanup failed: ${error instanceof Error ? error.stack : error}`),
		);
	};
	const handleSigint = () => handleSignal("SIGINT");
	const handleSigterm = () => handleSignal("SIGTERM");
	process.once("SIGINT", handleSigint);
	process.once("SIGTERM", handleSigterm);

	try {
		throwIfInterrupted();
		stateDirectory = await mkdtemp(join(tmpdir(), "mail-portal-folder-create-"));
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
				WRANGLER_LOG_PATH: join(logDirectory, `wrangler-${runStamp}.log`),
			}),
			(process) => {
				setupProcess = process;
			},
		);
		throwIfInterrupted();
		progress("[2/5] Starting an isolated Wiser runtime");
		serverProcess = spawn(
			"npm",
			["exec", "--", "react-router", "dev", "--host", "127.0.0.1", "--port", String(port), "--strictPort"],
			{
				cwd: root,
				env: localEnvironment({
					MAIL_PORTAL_PLAYWRIGHT_STATE: stateDirectory,
					MAIL_PORTAL_PLAYWRIGHT_CONFIG: playwrightConfigPath,
					WRANGLER_LOG_PATH: join(logDirectory, `wrangler-${runStamp}.log`),
				}),
				stdio: ["ignore", "pipe", "pipe"],
				detached: true,
			},
		);
		serverProcess.stdout.on("data", (chunk) => detail(`server stdout ${chunk}`));
		serverProcess.stderr.on("data", (chunk) => detail(`server stderr ${chunk}`),
    );
    await waitForServer(baseUrl, serverProcess);
    throwIfInterrupted();

    browser = await chromium.launch({ headless: true });
    throwIfInterrupted();
    progress("[3/5] Bootstrapping the isolated local session");
    const storageState = await authenticate(browser, baseUrl);
    progress("[4/5] Verifying mobile committed-response recovery and layout");
    await verifyViewport({
      browser,
      baseUrl,
      storageState,
      name: "mobile",
      viewport: { width: 390, height: 844 },
    });
    progress("[5/5] Verifying desktop committed-response recovery and layout");
    await verifyViewport({
      browser,
      baseUrl,
      storageState,
      name: "desktop",
      viewport: { width: 1440, height: 900 },
    });
    if (productFindings.length > 0) {
      throw new Error(`Product findings:\n- ${productFindings.join("\n- ")}`);
    }
    progress(
      "PASS: Resource creation and Automation dry runs are truthful and recoverable at both widths",
    );
  } finally {
    try {
      await drainCleanup();
    } finally {
      process.removeListener("SIGINT", handleSigint);
      process.removeListener("SIGTERM", handleSigterm);
    }
    throwIfInterrupted();
  }
}

main().catch((error) => {
  detail(
    error instanceof Error ? (error.stack ?? error.message) : String(error),
  );
  console.error(
    `FAIL: create and Automation replay verification failed.${productFindings.length ? ` Product findings: ${productFindings.join(" | ")}.` : ""} See ${logFilePath}`);
	process.exitCode = interruptedSignal
		? 128 + constants.signals[interruptedSignal]
		: 1;
});
