import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { chromium } from "playwright";
import { root, artifactDirectory, runStamp, logFilePath, wranglerLogPath, configPath, productFindings, expectProduct, progress, detail, formatFailure, delay, imageBox, deferred, pollValue, localEnvironment, freePort, runSetupCommand, waitForServer, stopServer, authenticate, observeBrowser, captureDiagnostic, assertNoHorizontalOverflow, assertAuthoritativeIframe } from "./email-body/harness.mjs";
import { selectedId, replyId, subject, selectedPreview, selectedFullBody, replyFullBody, cidAttachmentId, cidSrcsetOnlyAttachmentId, remoteTailLine, hostileId, hostileSubject, hostileBody, viewerLayoutId, viewerLayoutSubject, wideMailId, wideMailSubject, wideMailCode, wideMailTail, selectedEmail, routeInbox, installMailFixture, installViewerLayoutFixture, installCidFixture } from "./email-body/fixtures.mjs";

const emailListOnly = process.argv.includes("--email-list-only");
const cidOnly = process.argv.includes("--cid-only");
const viewerLayoutOnly = process.argv.includes("--viewer-layout-only");

mkdirSync(artifactDirectory, { recursive: true });

async function verifyEmailListRetry({ context, baseUrl, name }) {
	const page = await context.newPage();
	page.setDefaultTimeout(15_000);
	observeBrowser(page, `${name} email-list-retry`);
	let allowSuccess = false;
	let listRequests = 0;
	try {
		// Later routes run first: this one fails the list until Try again lets the fixture answer.
		await routeInbox(page, [selectedEmail]);
		await page.route("**/api/v1/lists/inbox*", async (route) => {
			listRequests += 1;
			detail(`${name} list request ${listRequests} ${route.request().url()}`);
			if (allowSuccess) return route.fallback();
			await route.fulfill({
				status: 503,
				contentType: "application/json",
				body: JSON.stringify({ error: "fixture list unavailable" }),
			});
		});

		await page.goto(`${baseUrl}/inbox`, { waitUntil: "domcontentloaded" });
		const loadError = page.getByRole("alert").filter({ hasText: "Inbox Could Not Load" });
		await loadError.waitFor();
		assert.equal(
			await page.getByRole("heading", { name: "Inbox Zero" }).count(),
			0,
			"a failed list read must not claim the inbox is empty",
		);
		assert.ok(listRequests >= 1);
		const requestsAtSettledError = listRequests;
		await delay(1_000);
		assert.equal(
			listRequests,
			requestsAtSettledError,
			"a settled list error must wait for explicit retry",
		);
		await page.screenshot({
			path: join(artifactDirectory, `email-body-${runStamp}-${name}-list-error.png`),
		});

		allowSuccess = true;
		await loadError.getByRole("button", { name: "Try again" }).click();
		await page
			.locator("[data-row-open]", { hasText: subject }).first()
			.waitFor();
		assert.equal(await loadError.count(), 0);
		assert.equal(listRequests, requestsAtSettledError + 1);
		await assertNoHorizontalOverflow(page);
		detail(`${name} list failure stayed truthful and recovered on one explicit retry`);
	} catch (error) {
		await captureDiagnostic(page, name, "email-list-retry", error);
		throw error;
	} finally {
		await page.unrouteAll({ behavior: "ignoreErrors" });
		await page.close();
	}
}

async function openConversation(page, baseUrl) {
	const inboxUrl = `${baseUrl}/inbox`;
	for (let attempt = 1; attempt <= 3; attempt += 1) {
		await page.goto(inboxUrl, { waitUntil: "domcontentloaded" });
		const open = page.locator("[data-row-open]", { hasText: subject }).first();
		try {
			await open.waitFor({ timeout: 8_000 });
			await open.click();
			await page.getByRole("heading", { name: subject }).waitFor();
			return;
		} catch (error) {
			detail(`open conversation attempt ${attempt} at ${page.url()}: ${formatFailure(error)}`);
			if (attempt === 3) throw error;
			await delay(1_000);
		}
	}
}

async function verifyViewerLayout({ context, baseUrl, name }) {
	const page = await context.newPage();
	page.setDefaultTimeout(15_000);
	observeBrowser(page, `${name} viewer-layout`);
	try {
		await installViewerLayoutFixture(page);
		const inboxUrl = `${baseUrl}/inbox`;
		await page.goto(inboxUrl, { waitUntil: "domcontentloaded" });
		await page
			.locator("[data-row-open]", { hasText: viewerLayoutSubject }).first()
			.click();
		await page.getByRole("heading", { name: viewerLayoutSubject }).waitFor();
		const iframe = page
			.locator(`[data-conversation-message-id="${viewerLayoutId}"]`)
			.locator('iframe[aria-label="Email content"]');
		await iframe.waitFor();
		const iframeHandle = await iframe.elementHandle();
		assert.ok(iframeHandle);
		const contentFrame = await iframeHandle.contentFrame();
		assert.ok(contentFrame);
		await contentFrame.getByText("Viewer layout line 24", { exact: false }).waitFor();
		const geometry = await pollValue(
			() => Promise.all([
				iframe.evaluate((element) => ({
					height: element.getBoundingClientRect().height,
					top: element.getBoundingClientRect().top,
					bottom: element.getBoundingClientRect().bottom,
				})),
				contentFrame.evaluate(() => ({
					clientHeight: document.documentElement.clientHeight,
					scrollHeight: document.documentElement.scrollHeight,
				})),
			]).then(([frame, content]) => ({ frame, content })),
			(value) => value.content.scrollHeight > 0,
			"viewer layout iframe geometry",
		);
		assert.ok(
			geometry.content.scrollHeight <= geometry.content.clientHeight + 1,
			`email iframe owns an internal vertical scrollbar: ${JSON.stringify(geometry)}`,
		);
		assert.ok(
			geometry.frame.height >= geometry.content.scrollHeight - 1,
			`email iframe clips the message body: ${JSON.stringify(geometry)}`,
		);
		const lastLineBottom = await contentFrame
			.getByText("Viewer layout line 24", { exact: false })
			.evaluate((line) => line.getBoundingClientRect().bottom);
		assert.ok(
			lastLineBottom <= geometry.frame.height + 1,
			`last line sits below the visible frame: ${JSON.stringify({ lastLineBottom, geometry })}`,
		);
		await assertNoHorizontalOverflow(page);
		await page.screenshot({
			path: join(artifactDirectory, `email-body-${runStamp}-${name}-viewer-layout-mail.png`),
		});

		await page.goto(inboxUrl, { waitUntil: "domcontentloaded" });
		await page
			.locator("[data-row-open]", { hasText: wideMailSubject }).first()
			.click();
		await page.getByRole("heading", { name: wideMailSubject }).waitFor();
		const wideFrame = page
			.locator(`[data-conversation-message-id="${wideMailId}"]`)
			.locator('iframe[aria-label="Email content"]');
		await wideFrame.waitFor();
		const wideContent = await (await wideFrame.elementHandle())?.contentFrame();
		assert.ok(wideContent);
		await wideContent.getByText(wideMailTail).waitFor();
		const fit = await pollValue(
			() => Promise.all([
				wideFrame.evaluate((element) => element.getBoundingClientRect().height),
				wideContent.evaluate((code) => {
					const root = document.documentElement;
					const codeLine = [...document.querySelectorAll("p")]
						.find((line) => line.textContent === code);
					return {
						clientWidth: root.clientWidth,
						scrollWidth: root.scrollWidth,
						scrollHeight: root.scrollHeight,
						bodyBottom: document.body.getBoundingClientRect().bottom,
						codeRight: codeLine?.getBoundingClientRect().right ?? Infinity,
					};
				}, wideMailCode),
			]).then(([frameHeight, content]) => ({ frameHeight, ...content })),
			(value) => value.scrollWidth <= value.clientWidth + 1 &&
				value.frameHeight >= value.scrollHeight - 1,
			"wide mail fitted to the frame",
		);
		assert.ok(fit.codeRight <= fit.clientWidth + 1, `code is cut off: ${JSON.stringify(fit)}`);
		// Measuring the scaled body unscaled left the frame at its full-size
		// height: the mail shrank and a blank block sat under it.
		assert.ok(fit.frameHeight <= fit.bodyBottom + 1, `blank space under the mail: ${JSON.stringify(fit)}`);
		await assertNoHorizontalOverflow(page);
		await page.screenshot({
			path: join(artifactDirectory, `email-body-${runStamp}-${name}-viewer-layout-wide.png`),
		});
		detail(`${name} viewer keeps long mail fully readable`);
	} catch (error) {
		await captureDiagnostic(page, name, "viewer-layout", error);
		throw error;
	} finally {
		await page.unrouteAll({ behavior: "ignoreErrors" });
		await page.close();
	}
}

async function verifyInlineCidRendering({ context, baseUrl, name }) {
	const page = await context.newPage();
	page.setDefaultTimeout(15_000);
	observeBrowser(page, `${name} inline-cid`);
	const counters = { referenced: 0, unreferenced: 0, srcsetOnly: 0, direct: 0, relativeRemote: 0, proxied: [] };
	try {
		await installCidFixture(page, counters);
		await openConversation(page, baseUrl);
		const iframe = page
			.locator(`[data-conversation-message-id="${selectedId}"]`)
			.locator('iframe[aria-label="Email content"]');
		await iframe.waitFor();
		const srcdoc = await iframe.getAttribute("srcdoc");
		assert.match(srcdoc ?? "", /script-src 'none'/u);
		assert.match(srcdoc ?? "", /img-src 'self' data:">/u);
		assert.doesNotMatch(srcdoc ?? "", /<script\b/iu);
		assert.ok((await iframe.getAttribute("sandbox")).split(" ").includes("allow-same-origin"));
		assert.ok(!(await iframe.getAttribute("sandbox")).split(" ").includes("allow-scripts"));
		assert.equal(await page.getByRole("button", { name: "Load images" }).count(), 0);

		// Pictures show with nothing to click: embedded ones from the message's own attachments.
		const optedInContentFrame = page.frameLocator(`[data-conversation-message-id="${selectedId}"] iframe[aria-label="Email content"]`);
		const optedInInlineImage = optedInContentFrame.locator('img[alt="CID render proof"]');
		for (const [alt, attachment] of [["CID render proof", cidAttachmentId], ["CID srcset only", cidSrcsetOnlyAttachmentId]]) {
			await pollValue(
				() => optedInContentFrame.locator(`img[alt="${alt}"]`).evaluate((image) => ({ complete: image.complete, naturalWidth: image.naturalWidth, source: image.currentSrc })),
				(value) => value.complete && value.naturalWidth === 1 && value.source.endsWith(`/emails/${selectedId}/attachments/${attachment}`),
				`${alt} shows its attachment`,
			);
		}
		assert.equal(counters.referenced, 1);
		assert.equal(counters.srcsetOnly, 1);
		assert.equal(counters.unreferenced, 0);

		// Remote ones through the image route, http included; the frame follows a late picture down.
		const bannerBox = await pollValue(
			async () => imageBox(await (await iframe.elementHandle()).contentFrame(), "Remote banner"),
			(value) => value.display !== "none" && value.height > 100,
			"remote banner shows by default",
		);
		const grown = await pollValue(
			() => Promise.all([
				iframe.evaluate((element) => element.getBoundingClientRect().height),
				optedInContentFrame.locator("#mail-root").evaluate((root) => root.getBoundingClientRect().bottom),
			]).then(([frameHeight, bottom]) => ({ frameHeight, bottom })),
			(value) => value.frameHeight >= value.bottom - 1 && value.frameHeight > bannerBox.height,
			"the frame grows to fit a late picture",
		);
		assert.ok(grown.frameHeight >= grown.bottom - 1, `the email frame clips the message body: ${JSON.stringify(grown)}`);
		await optedInContentFrame.getByText(remoteTailLine).waitFor();
		assert.deepEqual(
			[...counters.proxied].sort(),
			["http://insecure.example/pixel.png", "https://banner.example/banner.svg", "https://tracker.example/pixel.png"],
		);
		assert.equal(counters.direct, 0);
		assert.equal(counters.relativeRemote, 0);
		await assertNoHorizontalOverflow(page);
		await page.screenshot({
			path: join(artifactDirectory, `email-body-${runStamp}-${name}-images.png`),
		});

		await optedInInlineImage.click();
		const preview = page.getByRole("dialog", { name: "inline-proof.png" });
		await preview.getByRole("img", { name: "inline-proof.png" }).waitFor();
		await preview.getByRole("button", { name: "Close preview" }).click();
		await preview.waitFor({ state: "hidden" });
		const backToList = page.getByRole("button", { name: "Back to the list" });
		if (await backToList.isVisible()) {
			const conversationUrl = page.url();
			await backToList.click();
			const left = await page.waitForURL((url) => url.href !== conversationUrl, { timeout: 3_000 }).then(() => true, () => false);
			expectProduct(left, `${name}: "Back to the list" in an open conversation does nothing (URL stays ${new URL(conversationUrl).pathname}). useUIStore.closePanel replaces composeOptions with a new object when no composer is open, so the email-list subscription's "next.composeOptions === previous.composeOptions" guard never passes and closeConversation() never runs (app/hooks/useUIStore.ts closePanel, app/routes/email-list.tsx)`);
			// Leave through the mail menu instead, so the switch below is still an in-app navigation without a reload.
			if (!left) {
				await page.getByRole("button", { name: "Mail menu", exact: true }).click();
				await page.locator("#mail-navigation").getByRole("link", { name: /^Inbox/u }).click();
			}
		}
		await page
			.locator("[data-row-open]", { hasText: hostileSubject }).first()
			.click();
		await page.getByRole("heading", { name: hostileSubject }).waitFor();
		const hostileIframe = page
			.locator(`[data-conversation-message-id="${hostileId}"]`)
			.locator('iframe[aria-label="Email content"]');
		await hostileIframe.waitFor();
		const firstHostileSrcdoc = await hostileIframe.getAttribute("srcdoc");
		assert.doesNotMatch(firstHostileSrcdoc ?? "", /Authenticated CID image/);
		const settledHostileSrcdoc = await pollValue(
			() => hostileIframe.getAttribute("srcdoc"),
			(value) => typeof value === "string" && value.includes(hostileBody),
			"hostile metadata message render",
		);
		assert.doesNotMatch(settledHostileSrcdoc, /Authenticated CID image/);
		assert.equal(await page.getByRole("dialog").filter({ has: page.getByRole("button", { name: "Close preview" }) }).count(), 0);
		await assertNoHorizontalOverflow(page);
		detail(`${name} used a script-free frame, showed CID and proxied remote images by default, opened the attachment preview, and cleared prior content on message switch`);
	} catch (error) {
		await captureDiagnostic(page, name, "inline-cid", error);
		throw error;
	} finally {
		await page.unrouteAll({ behavior: "ignoreErrors" });
		await page.close();
	}
}

async function verifyDelayedSelected({ context, baseUrl, name }) {
	const page = await context.newPage();
	page.setDefaultTimeout(15_000);
	observeBrowser(page, `${name} delayed-selected`);
	const gate = deferred();
	let selectedRequests = 0;
	try {
		await installMailFixture(page, async ({ route, messageId }) => {
			if (messageId !== selectedId) {
				await route.fulfill({ status: 200, contentType: "text/plain", body: replyFullBody });
				return;
			}
			selectedRequests += 1;
			await gate.promise;
			await route.fulfill({ status: 200, contentType: "text/plain", body: selectedFullBody });
		});
		await openConversation(page, baseUrl);
		await page.getByText("alice@example.com", { exact: true }).first().waitFor();
		await page.getByRole("status").filter({
			hasText: "Loading complete message from alice@example.com…",
		}).waitFor();
		await page.getByRole("button", { name: "More actions" }).click();
		// A menu on desktop, a sheet of buttons on the phone.
		await page.getByRole("menuitem", { name: "Forward", exact: true }).or(page.getByRole("group", { name: "This Conversation" }).getByRole("button", { name: "Forward", exact: true })).click();
		await page.getByText("This message is still loading. Forward it again in a moment.").first().waitFor();
		assert.equal(await page.getByLabel("Message body", { exact: true }).count(), 0);
		assert.equal(selectedRequests, 1);
		await page.screenshot({
			path: join(artifactDirectory, `email-body-${runStamp}-${name}-loading.png`),
		});

		gate.resolve();
		await assertAuthoritativeIframe(page, selectedId, selectedFullBody, selectedPreview);
		assert.equal(selectedRequests, 1);
		await page.screenshot({
			path: join(artifactDirectory, `email-body-${runStamp}-${name}-loaded.png`),
		});
		const message = page.locator(`[data-conversation-message-id="${selectedId}"]`);
		await message.getByRole("button", { name: "Message actions" }).click();
		await page.getByRole("menuitem", { name: "Forward", exact: true }).or(page.getByRole("group", { name: "This message" }).getByRole("button", { name: "Forward", exact: true })).click();
		const editor = page.getByLabel("Message body", { exact: true });
		await editor.waitFor();
		const editorHtml = await pollValue(
			() => editor.innerHTML(),
			(value) => value.includes(selectedFullBody),
			"Forward composer authoritative body",
		);
		assert.match(editorHtml, new RegExp(selectedFullBody));
		assert.doesNotMatch(editorHtml, new RegExp(selectedPreview));
		assert.equal(selectedRequests, 1);
		await assertNoHorizontalOverflow(page);
		detail(`${name} delayed selected body used one request and Forward used authoritative content`);
	} catch (error) {
		await captureDiagnostic(page, name, "delayed-selected", error);
		throw error;
	} finally {
		gate.resolve();
		await page.unrouteAll({ behavior: "ignoreErrors" });
		await page.close();
	}
}

async function verifyCollapseCancellation({ context, baseUrl, name }) {
	const page = await context.newPage();
	page.setDefaultTimeout(15_000);
	observeBrowser(page, `${name} collapse-cancellation`);
	const replyGate = deferred();
	let selectedRequests = 0;
	let replyRequests = 0;
	const replyFailure = deferred();
	page.on("requestfailed", (request) => {
		if (decodeURIComponent(new URL(request.url()).pathname).endsWith(`/emails/${replyId}/body`)) {
			replyFailure.resolve(request.failure()?.errorText ?? "unknown");
		}
	});
	try {
		await installMailFixture(page, async ({ route, messageId }) => {
			if (messageId === selectedId) {
				selectedRequests += 1;
				await route.fulfill({ status: 200, contentType: "text/plain", body: selectedFullBody });
				return;
			}
			replyRequests += 1;
			await replyGate.promise;
			await route.fulfill({ status: 200, contentType: "text/plain", body: replyFullBody });
		});
		await openConversation(page, baseUrl);
		await assertAuthoritativeIframe(page, selectedId, selectedFullBody, selectedPreview);
		const older = page.locator(`[data-conversation-message-id="${replyId}"]`);
		await older.waitFor();
		await older.getByRole("button").first().click();
		await older.getByText("Loading complete message from bob@example.com…").waitFor();
		assert.equal(replyRequests, 1);
		await older.getByRole("button", { name: "Collapse message from bob@example.com" }).click();
		const errorText = await Promise.race([
			replyFailure.promise,
			delay(5_000).then(() => "timeout"),
		]);
		assert.equal(errorText, "net::ERR_ABORTED");
		assert.equal(selectedRequests, 1);
		assert.equal(replyRequests, 1);
		await page.screenshot({
			path: join(artifactDirectory, `email-body-${runStamp}-${name}-collapse-abort.png`),
		});
		await assertNoHorizontalOverflow(page);
		detail(`${name} collapse aborted only the older body request`);
	} catch (error) {
		await captureDiagnostic(page, name, "collapse-cancellation", error);
		throw error;
	} finally {
		replyGate.resolve();
		await page.unrouteAll({ behavior: "ignoreErrors" });
		await page.close();
	}
}

async function verifyRetryRecovery({ context, baseUrl, name }) {
	const page = await context.newPage();
	page.setDefaultTimeout(15_000);
	observeBrowser(page, `${name} retry-recovery`);
	let selectedRequests = 0;
	try {
		await installMailFixture(page, async ({ route, messageId }) => {
			if (messageId !== selectedId) {
				await route.fulfill({ status: 200, contentType: "text/plain", body: replyFullBody });
				return;
			}
			selectedRequests += 1;
			if (selectedRequests === 1) {
				await route.fulfill({
					status: 503,
					contentType: "application/json",
					body: JSON.stringify({
						error: "Complete message body is temporarily unavailable",
						code: "BODY_OBJECT_UNAVAILABLE",
					}),
				});
				return;
			}
			await route.fulfill({ status: 200, contentType: "text/plain", body: selectedFullBody });
		});
		await openConversation(page, baseUrl);
		const alert = page.getByRole("alert").filter({ hasText: "Complete message unavailable" });
		await alert.waitFor();
		await alert.getByText(
			"The complete message from alice@example.com could not be loaded.",
			{ exact: true },
		).waitFor();
		assert.equal(
			await page
				.locator(`[data-conversation-message-id="${selectedId}"]`)
				.locator('iframe[aria-label="Email content"]')
				.count(),
			0,
		);
		assert.equal(selectedRequests, 1);
		await page.screenshot({
			path: join(artifactDirectory, `email-body-${runStamp}-${name}-error.png`),
		});
		await alert.getByRole("button", {
			name: "Retry loading complete message from alice@example.com",
		}).click();
		await assertAuthoritativeIframe(page, selectedId, selectedFullBody, selectedPreview);
		assert.equal(selectedRequests, 2);
		await page.screenshot({
			path: join(artifactDirectory, `email-body-${runStamp}-${name}-recovered.png`),
		});
		await assertNoHorizontalOverflow(page);
		detail(`${name} retry recovered on the second explicit request without preview fallback`);
	} catch (error) {
		await captureDiagnostic(page, name, "retry-recovery", error);
		throw error;
	} finally {
		await page.unrouteAll({ behavior: "ignoreErrors" });
		await page.close();
	}
}

async function verifyViewport({ browser, baseUrl, storageState, name, viewport }) {
	progress(`Verifying ${name} at ${viewport.width}x${viewport.height}`);
	const context = await browser.newContext({ storageState, viewport });
	try {
		if (viewerLayoutOnly) {
			await verifyViewerLayout({ context, baseUrl, name });
			return;
		}
		if (cidOnly) {
			await verifyInlineCidRendering({ context, baseUrl, name });
			return;
		}
		await verifyEmailListRetry({ context, baseUrl, name });
		if (emailListOnly) return;
		await verifyViewerLayout({ context, baseUrl, name });
		await verifyInlineCidRendering({ context, baseUrl, name });
		await verifyDelayedSelected({ context, baseUrl, name });
		await verifyCollapseCancellation({ context, baseUrl, name });
		await verifyRetryRecovery({ context, baseUrl, name });
	} finally {
		await context.close();
	}
}

async function main() {
	progress(`Email body Playwright verification started. Detailed log: ${logFilePath}`);
	let stateDirectory;
	let serverProcess;
	let browser;
	try {
		stateDirectory = mkdtempSync(join(tmpdir(), "mail-portal-email-body-"));
		const port = Number(process.env.VERIFY_PORT) || (await freePort());
		const baseUrl = `http://127.0.0.1:${port}`;
		progress("[1/5] Preparing an isolated local database");
		await runSetupCommand(
			[
				"wrangler", "d1", "migrations", "apply", "DB", "--local",
				"--config", configPath, "--persist-to", stateDirectory,
			],
			localEnvironment({ CI: "1", WRANGLER_LOG_PATH: wranglerLogPath }),
		);
		progress("[2/5] Starting an isolated Wiser runtime");
		serverProcess = spawn(
			"npm",
			["exec", "--", "react-router", "dev", "--host", "127.0.0.1", "--port", String(port), "--strictPort"],
			{
				cwd: root,
				env: localEnvironment({
					MAIL_PORTAL_PLAYWRIGHT_STATE: stateDirectory,
					MAIL_PORTAL_PLAYWRIGHT_CONFIG: configPath,
					WRANGLER_LOG_PATH: wranglerLogPath,
				}),
				stdio: ["ignore", "pipe", "pipe"],
				detached: true,
			},
		);
		serverProcess.stdout.on("data", (chunk) => detail(`server stdout ${chunk}`));
		serverProcess.stderr.on("data", (chunk) => detail(`server stderr ${chunk}`));
		await waitForServer(baseUrl, serverProcess);
		browser = await chromium.launch({ headless: true, timeout: 15_000 });
		progress("[3/5] Bootstrapping the isolated authenticated session");
		const storageState = await authenticate(browser, baseUrl);
		progress("[4/5] Running mobile-first verification");
		await verifyViewport({
			browser,
			baseUrl,
			storageState,
			name: "mobile",
			viewport: { width: 390, height: 844 },
		});
		progress("[5/5] Running desktop verification");
		await verifyViewport({
			browser,
			baseUrl,
			storageState,
			name: "desktop",
			viewport: { width: 1440, height: 900 },
		});
		let passMessage =
			"PASS: email-list failures are truthful and recoverable, long mail is unclipped, and authoritative email bodies are exact, cancellable, retryable, and Forward-safe at both widths";
		if (viewerLayoutOnly) {
			passMessage =
				"PASS: long single-message mail owns no internal vertical scrollbar at both widths";
		} else if (cidOnly) {
			passMessage =
				"PASS: CID and remote images show by default in the script-free frame, remote ones only through the image route, at both widths";
		} else if (emailListOnly) {
			passMessage =
				"PASS: email-list failures are truthful and recoverable at both widths";
		}
		if (productFindings.length > 0) throw new Error(`Product findings:\n- ${productFindings.join("\n- ")}`);
		progress(passMessage);
	} finally {
		await browser?.close();
		await stopServer(serverProcess);
		if (stateDirectory) await rm(stateDirectory, { recursive: true, force: true });
	}
}

main().catch((error) => {
	detail(formatFailure(error));
	console.error(`FAIL: email body Playwright verification failed.${productFindings.length ? ` Product findings: ${productFindings.join(" | ")}.` : ""} See ${logFilePath}`);
	process.exitCode = 1;
});
