// Compose, terminal-lock, bulk and outbound-delivery scenarios.
import assert from "node:assert/strict";
import { join } from "node:path";
import { logDirectory, runStamp, mailboxId, progress, detail, delay, within } from "./runtime.mjs";

export const productFindings = [];

function expectProduct(condition, finding) {
	if (condition || productFindings.includes(finding)) return;
	productFindings.push(finding);
	detail(`PRODUCT FINDING ${finding}`);
}

async function openCompose(page) {
	const compose = page.getByRole("region", { name: "New Message" });
	for (let attempt = 1; attempt <= 5; attempt += 1) {
		try {
			if (await compose.isVisible()) return compose;
			await page.getByRole("button", { name: "Compose", exact: true }).filter({ visible: true }).first().click({ timeout: 3_000 });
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

export async function verifyCompose({ context, baseUrl, name, viewport }) {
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
		const compose = await openCompose(page);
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
	// The signature's logo is already in the body; a blocked transfer adds no picture beside it.
	const imagesBefore = await editor.locator("img").count();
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
	assert.equal(await editor.locator("img").count(), imagesBefore);
	assert.equal(await attachmentInput.inputValue(), "");
	assert.equal(await inlineImageInput.inputValue(), "");
}

// The words "attach"/"attachment" are kept out of this draft so the missing-file prompt does not open on Send.
async function seedPersistedCompose(page, baseUrl, name) {
	await page.goto(inboxUrl(baseUrl), { waitUntil: "networkidle" });
	const compose = await openCompose(page);
	await compose.getByLabel("To", { exact: true }).fill("buyer@example.com");
	await compose.getByLabel("Subject", { exact: true }).fill(`Terminal file lock ${name}`);
	await compose.getByLabel("Message body", { exact: true }).fill("Hello from the file lock verification.");
	await compose.getByText("Draft saved", { exact: true }).waitFor();
	await page.waitForTimeout(500);
	return compose;
}

export async function verifyComposeTerminalLock({ context, baseUrl, name, mode }) {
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

// Bulk send is Compose › To many people; its files are the composer's own.
async function openBulkCompose(page, baseUrl) {
	await page.goto(inboxUrl(baseUrl), { waitUntil: "networkidle" });
	const compose = await openCompose(page);
	await compose.getByRole("button", { name: "To many people", exact: true }).click();
	await compose.getByLabel("Recipients", { exact: true }).fill("buyer@example.com");
	await compose.getByRole("status").filter({ hasText: "1 person will get it" }).waitFor();
	return compose;
}

export async function verifyBulk({ context, baseUrl, name }) {
	const page = await context.newPage();
	page.setDefaultTimeout(12_000);
	const browserEvents = observeBrowserErrors(page);
	const requests = await installCommittedResponseLoss(page);
	const filename = `bulk-${name}-proposal.pdf`;
	const bytes = Buffer.from(`bulk attachment bytes for ${name}`);
	try {
		const compose = await openBulkCompose(page, baseUrl);
		await compose.getByLabel("Subject", { exact: true }).fill(`Proposal ${name}`);
		await compose.getByLabel("Message body", { exact: true }).fill("Hello from the bulk verification.");
		const send = compose.getByRole("button", { name: "Review and send" });
		assert.equal(await send.isEnabled(), true);
		await compose.getByLabel("Choose files to attach").setInputFiles({ name: filename, mimeType: "application/pdf", buffer: bytes });
		const retry = compose.getByRole("button", { name: `Retry ${filename}` });
		await retry.waitFor();
		assert.equal(await send.isDisabled(), true);
		await page.screenshot({ path: join(logDirectory, `attachment-retry-${runStamp}-${name}-bulk-failure.png`), fullPage: true });
		await retry.focus();
		await retry.press("Enter");
		await retry.waitFor({ state: "hidden" });
		await send.click({ trial: true });
		const uploadId = await assertRetryIdentity(requests, bytes);
		const reserveRequestPromise = page.waitForRequest((request) => request.method() === "POST" && /\/bulk\/operations\/[^/]+\/reserve$/.test(new URL(request.url()).pathname));
		await send.click();
		const confirm = page.getByRole("dialog").filter({ hasText: "Send to 1 Person?" });
		await confirm.getByRole("button", { name: "Send to 1 person" }).click();
		const reserveBody = (await reserveRequestPromise).postDataJSON();
		assert.deepEqual(reserveBody.attachmentUploadIds, [uploadId]);
		await confirm.waitFor({ state: "hidden" });
		await page.screenshot({ path: join(logDirectory, `attachment-retry-${runStamp}-${name}-bulk-success.png`), fullPage: true });
		const geometry = await assertNoHorizontalOverflow(page);
		assertExpectedLostConnection(browserEvents, requests[0].url);
		detail(`${name} bulk ${JSON.stringify({ geometry, attachmentUploadIds: reserveBody.attachmentUploadIds })}`);
	} catch (error) {
		detail(`${name} bulk diagnostic URL ${page.url()}`);
		detail(`${name} bulk diagnostic body ${(await page.locator("body").innerText()).slice(0, 4_000)}`);
		await page.screenshot({ path: join(logDirectory, `attachment-retry-${runStamp}-${name}-bulk-diagnostic.png`), fullPage: true });
		throw error;
	} finally {
		await page.close();
	}
}

export async function verifyBulkInFlightRemoval({ context, baseUrl, name }) {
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
		const compose = await openBulkCompose(page, baseUrl);
		await compose.getByLabel("Subject", { exact: true }).fill("Stalled upload recovery");
		await compose.getByLabel("Message body", { exact: true }).fill("Hello");
		const send = compose.locator('button[type="submit"]').filter({ hasText: /^(Review and send|Uploading…)$/u });
		assert.equal(await send.isEnabled(), true);
		const interceptedRequest = page.waitForRequest((request) => request.method() === "PUT" && new URL(request.url()).pathname.includes("/attachment-uploads/"), { timeout: 12_000 });
		await compose.getByLabel("Choose files to attach").setInputFiles({ name: filename, mimeType: "application/pdf", buffer: Buffer.from("stalled attachment") });
		await interceptedRequest;
		const row = compose.getByRole("listitem").filter({ hasText: filename });
		await row.getByText("Uploading…", { exact: true }).waitFor();
		assert.equal(await send.isDisabled(), true);
		await page.screenshot({ path: join(logDirectory, `attachment-retry-${runStamp}-${name}-bulk-uploading.png`), fullPage: true });
		await row.getByRole("button", { name: `Remove ${filename}` }).click();
		await row.waitFor({ state: "hidden" });
		assert.equal(await send.isEnabled(), true);
		releaseRoute();
		await delay(100);
		assert.equal(await row.count(), 0);
		assert.equal(await send.isEnabled(), true);
		assert.ok(interceptedUrl);
		assert.deepEqual(browserEvents.pageErrors, []);
		assert.deepEqual(browserEvents.requestFailures.filter((failure) => failure.url !== interceptedUrl && failure.errorText !== "net::ERR_ABORTED"), []);
		const unexpectedConsoleErrors = browserEvents.consoleErrors.filter((message) =>
			!message.includes("ERR_ABORTED") && !message.includes("ERR_CONNECTION_RESET") && !message.includes("Failed to fetch manifest patches"));
		assert.deepEqual(unexpectedConsoleErrors, []);
	} finally {
		releaseRoute?.();
		await page.unrouteAll({ behavior: "wait" });
		await page.close();
	}
}

export async function verifyOutboundDeliveryActions({ context, baseUrl, name, viewport }) {
	const page = await context.newPage();
	page.setDefaultTimeout(12_000);
	const browserEvents = observeBrowserErrors(page);
	const now = "2026-07-16T08:00:00.000Z";
	const email = (id, subject) => ({
		id, thread_id: `thread-${id}`, folder_id: "outbox", subject, sender: mailboxId, recipient: "recipient@example.com",
		date: now, read: true, snippet: "Outbound delivery recovery state", thread_count: 1, thread_unread_count: 0,
	});
	const emails = [
		email("outbound-queued", "Queued retry cancellation"),
		email("outbound-failed", "Retryable provider rejection"),
		email("outbound-unknown", "Ambiguous provider acceptance"),
		email("outbound-integrity", "Attachment integrity failure"),
	];
	// Each send is an operation: GET /operations lists them, cancel and retry answer with the moved row.
	const actorId = (await (await page.request.get(`${baseUrl}/api/v1/me`)).json()).id;
	const send = (id, emailId, state, error = null) => ({
		id, mailboxId, kind: "send", subject: { kind: "conversation", id: `thread-${emailId}` }, emailId, state, title: "recipient@example.com",
		progress: null, error, deadlineAt: state === "queued" ? "2099-01-01T00:00:00.000Z" : null, scheduled: false, resentAs: null,
		actor: { kind: "user", id: actorId }, createdAt: now, updatedAt: now,
	});
	const operations = [
		send("delivery-queued", "outbound-queued", "queued"),
		send("delivery-failed", "outbound-failed", "failed", { code: "ses_rejected", retryable: true }),
		send("delivery-unknown", "outbound-unknown", "failed", { code: "unclear", retryable: false }),
		send("delivery-integrity", "outbound-integrity", "failed", { code: "attachment_content_mismatch", retryable: false }),
	];
	const mutationRequests = [];
	await page.route("**/api/v1/lists/*", async (route) => {
		const list = new URL(route.request().url()).pathname.split("/").at(-1);
		// Mail still sending heads Sent; Sent itself is empty here.
		const items = list === "sending" ? emails.map((row, rank) => ({ ...row, mailboxId, rank, latest_at: now })) : [];
		await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ items, total: items.length, nextCursor: null }) });
	});
	await page.route("**/api/v1/operations", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ mailboxes: { [mailboxId]: operations } }) }));
	await page.route("**/api/v1/mailboxes/*/operations/*/*", async (route) => {
		const request = route.request();
		const [operationId, action] = new URL(request.url()).pathname.split("/").slice(-2);
		const body = request.postData() ? request.postDataJSON() : undefined;
		mutationRequests.push({ operationId, action, body: action === "retry" ? body : undefined });
		const current = operations.find((item) => item.id === operationId);
		assert.ok(current);
		// Cancelling a retry gives back the failure it was retrying; a retry queues the send again.
		Object.assign(current, action === "cancel" ? { state: "failed", error: { code: "ses_throttled", retryable: true }, deadlineAt: null }
			: { state: "queued", error: null, deadlineAt: "2099-01-01T00:00:00.000Z" }, { updatedAt: new Date().toISOString() });
		await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ operation: current }) });
	});
	try {
		await page.goto(inboxUrl(baseUrl, "sent"), { waitUntil: "networkidle" });
		const row = (id) => page.locator(`[data-email-id="${id}"]`);
		for (const id of emails.map((item) => item.id)) await row(id).waitFor();

		const rowButton = (id, label) => row(id).locator("button").filter({ hasText: new RegExp(`^${label}$`, "u") });
		const cancel = rowButton("outbound-queued", "Cancel");
		const retry = rowButton("outbound-failed", "Retry");
		const retryUnknown = rowButton("outbound-unknown", "Retry anyway");
		for (const control of [cancel, retry, retryUnknown]) await control.waitFor();
		assert.equal(await row("outbound-integrity").getByRole("button", { name: /retry/i }).count(), 0);
		await row("outbound-integrity").getByText("An attachment could not be read back as it was when you sent.", { exact: true }).waitFor({ state: "attached" });
		const initialGeometry = await assertNoHorizontalOverflow(page);
		await page.screenshot({ path: join(logDirectory, `outbound-delivery-${runStamp}-${name}-states.png`), fullPage: true });

		await cancel.click();
		// The cancelled retry's row shows the failure it restored, with Retry again.
		await rowButton("outbound-queued", "Retry").waitFor();
		await retry.click();
		await rowButton("outbound-failed", "Cancel").waitFor();
		await retryUnknown.focus();
		await retryUnknown.press("Enter");
		const duplicateRisk = page.getByRole("alertdialog").filter({ hasText: "Retry Anyway?" });
		await duplicateRisk.getByText(/may already have gone out/i).waitFor();
		await duplicateRisk.getByRole("button", { name: "Retry anyway" }).click();
		await duplicateRisk.waitFor({ state: "hidden" });

		assert.deepEqual(mutationRequests, [
			{ operationId: "delivery-queued", action: "cancel", body: undefined },
			{ operationId: "delivery-failed", action: "retry", body: { acknowledgeDuplicateRisk: false } },
			{ operationId: "delivery-unknown", action: "retry", body: { acknowledgeDuplicateRisk: true } },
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
