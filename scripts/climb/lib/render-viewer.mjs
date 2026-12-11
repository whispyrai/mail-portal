import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { chromium, webkit } from "playwright";
import sharp from "sharp";
import { enc } from "./render-corpus.mjs";
import { probeFrame, probeParent } from "./render-probe.mjs";
import { delay, sessionCookie } from "./runtime.mjs";

const FRAME = 'iframe[aria-label="Email content"], iframe[title="Email content"]';
const TARGET = (id) => `[data-conversation-message-id="${id}"],[data-intelligence-message-id="${id}"]`;
const VIEWPORTS = [{ width: 1440, height: 900 }, { width: 390, height: 844 }];
const THEMES = ["light", "dark"];
const WAIT_MS = 4_500;
const SLOW_MS = 2_000;
export const IMAGE_PASSES = ["default", "loaded"];
/** Classes that measure time and load. They run in their own pass at two workers, so they measure the app, not the box. */
export const TIMING_CLASSES = ["slow", "blank", "cutOff", "gap", "pendingImages"];
const CSP = /content.security.policy|securitypolicyviolation/i;
const PLAYWRIGHT_SW_ERROR = "Failed to read the 'serviceWorker' property from 'Navigator': Service worker is disabled because the context is sandboxed and lacks the 'allow-same-origin' flag.";

export function isPlaywrightServiceWorkerError(error) {
	// Playwright injects the serviceWorkers:block shim into opaque srcdoc
	// frames too. The bare anonymous line is the shim, not the mail script.
	return error.name === "SecurityError" && error.message === PLAYWRIGHT_SW_ERROR &&
		error.stack?.split("\n")[1]?.trim() === "at <anonymous>:3:15";
}

const STUB_SIZES = [[64, 48], [320, 180], [600, 240]];
const images = STUB_SIZES.map(([width, height]) => sharp({
	create: { width, height, channels: 3, background: "#597a9a" },
}).png().toBuffer());

export async function stubImage(url) {
	const host = new URL(url).hostname;
	if (/(?:^|\.)(?:invalid|test|localhost)$/.test(host)) return null;
	return images[createHash("sha256").update(url).digest()[0] % images.length];
}

export async function engines() {
	const started = [];
	try {
		started.push({ name: "chromium", browser: await chromium.launch({ headless: true }), viewports: VIEWPORTS });
		if (existsSync(webkit.executablePath())) {
			// A user-level WebKit (no root for its system libraries) keeps them, and Mesa's EGL vendor file, beside it.
			const egl = join(homedir(), "climb/webkit-libs/root/usr/share/glvnd/egl_vendor.d");
			if (existsSync(egl)) {
				process.env.PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS ??= "1";
				process.env.__EGL_VENDOR_LIBRARY_DIRS ??= egl;
			}
			try {
				started.push({ name: "webkit", browser: await webkit.launch({ headless: true }), viewports: VIEWPORTS.slice(1) });
			} catch {
				started.push({ name: "webkit", reason: "Installed but Playwright could not launch it" });
			}
		} else started.push({ name: "webkit", reason: "Playwright WebKit is not installed" });
		return started;
	} catch (error) {
		await Promise.all(started.map((entry) => entry.browser?.close()));
		throw error;
	}
}

export function browserSession(app, browser, viewport) {
	const cookies = new Map();
	return async () => {
		const context = await browser.newContext({ viewport, timezoneId: "Africa/Cairo", serviceWorkers: "block", colorScheme: "light" });
		const page = await context.newPage();
		page.setDefaultTimeout(4_000);
		let account;
		let opened = 0;
		let events = [];
		let outsideImages = new Map();
		let imageActions = 0;
		await context.route((url) => url.origin !== app.baseUrl, async (route) => {
			const request = route.request();
			if (request.resourceType() !== "image") return route.abort();
			const frame = request.frame();
			if (frame !== page.mainFrame()) {
				outsideImages.set(frame, (outsideImages.get(frame) ?? 0) + 1);
				imageActions++;
			}
			const body = await stubImage(request.url());
			if (body) await route.fulfill({ contentType: "image/png", body });
			else await route.fulfill({ status: 404, body: "" });
		});
		await context.routeWebSocket((url) => new URL(url).host !== new URL(app.baseUrl).host, (ws) => ws.close());
		page.on("console", (event) => {
			if (CSP.test(event.text())) events.push("csp");
			else if (event.type() === "error") events.push(`console: ${event.text().slice(0, 160)}`);
		});
		page.on("pageerror", (error) => {
			if (!isPlaywrightServiceWorkerError(error)) events.push(`console: ${String(error).slice(0, 160)}`);
		});
		await context.exposeBinding("g3rPolicyViolation", () => events.push("csp"));
		await context.addInitScript(() => document.addEventListener("securitypolicyviolation", () => window.g3rPolicyViolation()));

		return {
			page, context,
			async open(row, cold = false) {
				if (account !== row.account.email) {
					await page.goto("about:blank");
					await context.clearCookies();
					if (!cookies.has(row.account.email)) cookies.set(row.account.email, sessionCookie(app.baseUrl, row.account));
					const cookie = await cookies.get(row.account.email);
					await context.addCookies(cookie.split("; ").map((pair) => {
						const eq = pair.indexOf("=");
						return { name: pair.slice(0, eq), value: pair.slice(eq + 1), url: app.baseUrl };
					}));
					account = row.account.email;
					opened = 0;
				}
				events = [];
				outsideImages = new Map();
				imageActions = 0;
				let start = performance.now();
				// The global inbox's real reading pane accepts an exact message id.
				// The older app opens that id through its message deep link.
				const path = app.viewerRoute === "global-inbox"
					? `/inbox/${enc(row.mailbox)}/${enc(row.folder_id)}/${enc(row.id)}`
					: `/mailbox/${enc(row.mailbox)}/open/${enc(row.id)}`;
				// The conversation being left stays drawn until the new one commits: its "earlier messages" row is not this
				// message's, and in the same conversation this message is still drawn collapsed until the app opens it.
				const navigated = !cold && opened % 75 !== 0 && await page.evaluate(async ({ path, id, frame }) => {
					const router = window.__reactRouterDataRouter;
					if (!router) return false;
					const leaving = Array.from(document.querySelectorAll("[data-conversation-message-id]"));
					await router.navigate(path);
					const left = () => !leaving.some((node) => node.isConnected) || document.querySelector(`[data-conversation-message-id="${id}"]`)?.querySelector(frame);
					const until = performance.now() + 6_000;
					while (!left() && performance.now() < until) await new Promise(requestAnimationFrame);
					return true;
				}, { path, id: row.id, frame: FRAME });
				if (!navigated) {
					// The page being left cancels its own loads and WebKit reports each one: they are its errors, not this message's.
					await page.goto("about:blank");
					events = [];
					start = performance.now();
					await page.goto(app.baseUrl + path, { waitUntil: "domcontentloaded", timeout: 12_000 });
				}
				opened++;
				return start;
			},
			counters: (frame) => ({
				outsideImages: outsideImages.get(frame) ?? 0,
				console: events.filter((event) => event.startsWith("console")).length,
				...(events.some((event) => event.startsWith("console")) ? { reason: events.find((event) => event.startsWith("console")) } : {}),
				csp: events.filter((event) => event === "csp").length,
			}),
			phase() {
				events = [];
				outsideImages = new Map();
			},
			imageActions: () => imageActions,
		};
	};
}

async function opened(target, page) {
	const unfold = page.getByRole("button", { name: /^(?:\d+ earlier messages|(?:show|expand).*\b(?:messages|replies))/i }).first();
	await target.or(unfold).first().waitFor({ state: "attached", timeout: 6_000 });
	if (!(await target.count()) && await unfold.isVisible()) await unfold.click({ timeout: 2_000 });
	await target.waitFor({ state: "attached", timeout: 2_000 });
	const frame = target.locator(FRAME).first();
	if (!(await frame.count())) {
		const collapsed = target.locator(':scope > div > button[aria-expanded="false"], :scope > button').first();
		if (await collapsed.count()) {
			// The panel can expand this row itself while Playwright waits for the click.
			await collapsed.click({ timeout: 2_000 }).catch(async (error) => {
				if (!(await frame.count()) && await collapsed.count()) throw error;
			});
		}
	}
}

const frameReady = () => ({
	loaded: document.readyState === "complete",
	content: !!document.body?.children.length || !!document.body?.textContent?.trim(),
	images: Array.from(document.images).filter((img) => !img.complete && img.loading !== "lazy").length,
	bodyHeight: document.body?.scrollHeight ?? 0,
	text: !!document.body?.innerText.trim(),
	// The frame holds what it drew, no more than the gap rule allows below it.
	fits: document.documentElement.scrollHeight <= innerHeight + 2 &&
		(document.getElementById("mail-root") ?? document.body).getBoundingClientRect().bottom >= innerHeight - 24,
});

async function settle(session, target, source, start, consoleOnly) {
	const { page } = session;
	const frameLocator = target.locator(FRAME).first();
	let parent;
	let frame;
	let stable;
	let signature;
	let ready = false;
	let painted;
	do {
		const handle = await frameLocator.elementHandle({ timeout: 100 }).catch(() => null);
		try {
			parent = handle ? await handle.evaluate(probeParent) : await page.evaluate(probeParent, null);
			frame = await handle?.contentFrame();
			const state = frame && await frame.evaluate(frameReady).catch(() => null);
			const key = [parent?.height, parent?.width, state?.bodyHeight, state?.images, session.imageActions()].join(":");
			const now = performance.now();
			// First paint: the frame stands at a real height with the message's words drawn in it.
			if (painted === undefined && parent?.height > 8 && (state?.text || !source.text) && frame?.url() === "about:srcdoc") painted = Math.round(now - start);
			if (key !== signature) {
				signature = key;
				stable = now;
			}
			const expectBody = !!source.text || source.hasImages;
			const contentReady = !expectBody || (state?.content && frame.url() === "about:srcdoc");
			// Settled means the viewer has caught up: every picture is in and the frame holds what it drew.
			// A viewer that never catches up is measured at the deadline and reported as cut off.
			ready = (!expectBody || !!state?.loaded && state.images === 0 && state.fits) && contentReady && now - stable >= 90;
			if (ready) break;
		} finally {
			await handle?.dispose().catch(() => {});
		}
		await delay(55);
	} while (performance.now() - start < WAIT_MS);
	const ms = Math.round(performance.now() - start);
	const metrics = frame && !consoleOnly ? await frame.evaluate(probeFrame, parent) : null;
	return { parent, metrics, ready, ms, painted: painted ?? ms, ...session.counters(frame) };
}

export function findings(result, source, images) {
	const { parent, metrics: m } = result;
	const bad = {};
	const expectsText = !!source.text;
	// A deliberately hidden frame for a textless message in blocked mode is a fallback.
	if (expectsText && (!m?.visibleText || parent.height < 8) && !(source.hasImages && m?.drawnImages)) bad.blank = source.text.length;
	if ((parent.displayed || (expectsText && m)) && parent.height === 0) bad.zeroHeight = 1;
	if (parent.height > 0 && m?.bottom > parent.height + 2) bad.cutOff = Math.round(m.bottom - parent.height);
	if (parent.displayed && m && parent.height - m.bottom > 24) bad.gap = Math.round(parent.height - m.bottom);
	if (parent.sideways > 1) bad.pageOverflow = Math.ceil(parent.sideways);
	if (m?.sideways > 1) bad.frameOverflow = Math.ceil(m.sideways);
	if (m?.minimumFont != null && m.minimumFont < 9) bad.tinyText = +(9 - m.minimumFont).toFixed(3);
	if (m?.broken) bad.brokenImages = m.broken;
	if (m?.pending) bad.pendingImages = m.pending;
	if (result.outsideImages) bad.offOriginImages = result.outsideImages;
	if (images === "blocked" && (result.outsideImages || m?.drawnImages)) bad.blockedImagesShowing = Math.max(result.outsideImages, m?.drawnImages ?? 0);
	// A literal the sender's own text holds (code in a notification) is theirs; in our own mail every literal is ours.
	const flat = (text) => text.replace(/\s+/g, "");
	const literals = m?.literals ? m.literals.filter((literal) => source.own || !source.literalText.includes(flat(literal))).length : m?.markup;
	if (literals) bad.literalMarkup = literals;
	if (m?.minimumContrast != null && m.minimumContrast < 3) bad.lowContrast = +(3 - m.minimumContrast).toFixed(3);
	if (result.console) bad.consoleErrors = result.console;
	if (result.csp) bad.cspErrors = result.csp;
	// The bar is first paint; pictures arriving after the words are measured by the settle time in the report.
	if ((result.painted ?? result.ms) > SLOW_MS) bad.slow = result.painted ?? result.ms;
	return bad;
}

export async function measureMessage(session, row, engine, source, record, { cold = false, consoleOnly = false, timing = false } = {}) {
	const { page } = session;
	const target = page.locator(TARGET(row.id)).first();
	const [first] = engine.viewports;
	await page.setViewportSize(first);
	await page.emulateMedia({ colorScheme: "light" });
	const start = await session.open(row, cold);
	await opened(target, page);

	let actionStart = start;
	let modeAvailable;
	for (const requestedImages of IMAGE_PASSES) {
		// A viewer that always shows images has one state to measure.
		if (requestedImages === "loaded" && !modeAvailable) break;
		for (const viewport of engine.viewports) {
			for (const theme of THEMES) {
				const changedAt = actionStart ?? performance.now();
				await page.setViewportSize(viewport);
				await page.emulateMedia({ colorScheme: theme });
				const result = await settle(session, target, source, changedAt, consoleOnly);
				actionStart = null;
				const load = target.getByRole("button", { name: "Load images", exact: true });
				const hide = target.getByRole("button", { name: "Hide images", exact: true });
				modeAvailable = (await load.count()) > 0 || (await hide.count()) > 0;
				const images = !source.hasImages && !modeAvailable ? "not-applicable" : await hide.count() ? "loaded"
					: await load.count() ? "blocked" : "fixed";
				const problems = consoleOnly ? {
					...(result.console ? { consoleErrors: result.console } : {}),
					...(result.csp ? { cspErrors: result.csp } : {}),
				} : Object.fromEntries(Object.entries(findings(result, source, images))
					.filter(([name]) => TIMING_CLASSES.includes(name) === timing));
				await record({ theme, width: viewport.width, requestedImages, images, timed: timing,
					...result, findings: problems }, page, target);
			}
		}
		if (requestedImages === "default") {
			await page.setViewportSize(first);
			await page.emulateMedia({ colorScheme: "light" });
			const load = target.getByRole("button", { name: "Load images", exact: true });
			if (await load.count()) {
				session.phase();
				actionStart = performance.now();
				await load.click();
			}
		}
	}
}
