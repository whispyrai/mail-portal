// Walks the main screens at the four window sizes people use (1440×900, 1366×900, 390×844, 390×520) and fails if:
// - the app stops short of the window's bottom edge (no strip may be kept for anything);
// - a toast covers anything a person needs (a control, a link, a field, a heading or the logo), or cuts off its words;
// - a control moves when a toast comes or goes;
// - Send in an open reply is not fully on screen and uncovered, when it opens and after a long reply is typed.
//
//   BASE=http://127.0.0.1:5431 EMAIL=hesham@wiserchat.ai PASSWORD=… node scripts/verify-toast-clearance-playwright.mjs
//
// It needs a running app with mail in the signed-in person's inbox (the real-mail practice world). Time is frozen
// with Playwright's clock so one toast stays up while the walk moves through the app without reloading it.

import { chromium } from "playwright";

const base = process.env.BASE;
const email = process.env.EMAIL;
const password = process.env.PASSWORD;
if (!base || !email || !password) throw new Error("Set BASE, EMAIL and PASSWORD.");

const SIZES = [[1440, 900], [1366, 900], [390, 844], [390, 520]];
const NEEDED = "button, a[href], input, select, textarea, [role=button], [role=tab], [role=link], [role=menuitem], [role=checkbox], [role=searchbox], [contenteditable=true], h1, h2, h3, img, svg[role=img], [data-row-open]";

/** What the toast covers on this screen: every visible, uncovered needed element whose box meets the toast's. */
function overlaps(selector) {
	const toast = [...document.querySelectorAll("[data-toast-slot] > *")].find((node) => node.getClientRects().length);
	if (!toast) return { missing: true };
	const box = toast.getBoundingClientRect();
	const title = toast.querySelector("[data-toast-title]");
	const cut = [title, toast.querySelector("[data-toast-title] ~ p")].filter((node) => node && (node.scrollWidth > node.clientWidth + 1 || node.scrollHeight > node.clientHeight + 1)).map((node) => node.textContent);
	const offScreen = box.bottom > innerHeight + 0.5 || box.top < 0;
	toast.style.visibility = "hidden";
	const hits = [];
	for (const element of document.querySelectorAll(selector)) {
		if (toast.contains(element)) continue;
		const rect = element.getBoundingClientRect();
		if (rect.width < 2 || rect.height < 2 || rect.bottom <= 0 || rect.top >= innerHeight) continue;
		const style = getComputedStyle(element);
		if (style.visibility === "hidden" || style.opacity === "0") continue;
		const meets = rect.left < box.right && rect.right > box.left && rect.top < box.bottom && rect.bottom > box.top;
		if (!meets) continue;
		// Only what a person can see there: not a row scrolled out of its list, nor anything under a dialog's backdrop.
		const x = Math.min(Math.max(rect.left + rect.width / 2, box.left), box.right - 1);
		const y = Math.min(Math.max(rect.top + rect.height / 2, box.top), box.bottom - 1);
		const top = document.elementFromPoint(x, y);
		if (!top || !element.contains(top)) continue;
		hits.push(`${element.tagName.toLowerCase()} "${(element.getAttribute("aria-label") || element.textContent || "").trim().slice(0, 40)}"`);
	}
	toast.style.visibility = "";
	return { toast: { top: Math.round(box.top), bottom: Math.round(box.bottom), left: Math.round(box.left), right: Math.round(box.right) }, hits, cut, offScreen };
}

/** The app reaches the window's bottom edge: the shell ends there and what is drawn at the bottom row belongs to it. */
function fillsWindow() {
	const shell = document.querySelector("[data-mail-shell]");
	if (!shell) return "no app shell";
	const bottom = shell.getBoundingClientRect().bottom;
	if (Math.abs(bottom - innerHeight) > 1) return `the app ends at ${Math.round(bottom)} of ${innerHeight}`;
	for (const x of [8, innerWidth / 2, innerWidth - 8]) {
		const at = document.elementFromPoint(x, innerHeight - 2);
		if (!at || !(shell.contains(at) || at.closest("[data-compose-surface], [role=dialog]"))) return `the bottom edge at x=${Math.round(x)} is not the app`;
	}
	return null;
}

/** Send is fully inside the window and is what a tap at its centre reaches. */
function sendVisible() {
	const send = [...document.querySelectorAll("[data-compose-surface] button")].find((button) => button.textContent?.trim() === "Send");
	if (!send) return "no Send button";
	const rect = send.getBoundingClientRect();
	if (rect.top < 0 || rect.bottom > innerHeight + 0.5 || rect.left < 0 || rect.right > innerWidth + 0.5) return `Send is at ${Math.round(rect.top)}–${Math.round(rect.bottom)} of ${innerHeight}`;
	const at = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
	return at && send.contains(at) ? null : "Send is covered";
}

async function navigate(page, path) {
	await page.evaluate((to) => {
		history.pushState(null, "", to);
		dispatchEvent(new PopStateEvent("popstate"));
	}, path);
	await settle(page);
}

async function settle(page) {
	for (let i = 0; i < 8; i++) {
		await page.clock.runFor(16);
		await page.waitForTimeout(100);
	}
}

const failures = [];
const fail = (line) => {
	console.log(`FAIL ${line}`);
	failures.push(line);
};
const browser = await chromium.launch();
for (const [width, height] of SIZES) {
	const size = `${width}×${height}`;
	const phone = width < 500;
	const context = await browser.newContext({ viewport: { width, height }, hasTouch: phone, isMobile: phone });
	// The first-sign-in setup offer is its own check; here it would only add a row to every screen.
	await context.addInitScript((key) => localStorage.setItem(key, "yes"), `mail-portal:app-setup-seen:${email}`);
	const page = await context.newPage();
	page.setDefaultTimeout(15_000);
	await page.goto(`${base}/login`);
	await page.getByLabel("Email").fill(email);
	await page.getByLabel("Password").fill(password);
	await page.getByRole("button", { name: "Sign in" }).click();
	await page.waitForURL((url) => url.pathname !== "/login");
	await page.goto(`${base}/inbox`);
	const rows = page.locator("[role=listitem][data-email-id]");
	await rows.first().waitFor();
	// From here time moves only when the walk moves it, so the toast raised next outlives the whole walk.
	await page.clock.install();
	await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
	// A real star/unstar confirmation survives navigation while the clock is paused.
	const showToast = async () => {
		await rows.nth(1).getByRole("button", { name: "Conversation actions" }).click();
		await settle(page);
		await page.getByRole("menu").or(page.getByRole("dialog")).last().getByText(/^(Star|Unstar)$/).click();
		await settle(page);
	};
	await showToast();

	const screens = [
		["All Inboxes", async () => navigate(page, "/inbox")],
		["Updates", async () => navigate(page, "/inbox?tab=updates")],
		["Conversation", async () => { await navigate(page, "/inbox"); await rows.first().locator("[data-row-open]").click(); await settle(page); }],
		["Search", async () => navigate(page, "/search?q=contract")],
		["Waiting on Them", async () => navigate(page, "/inbox?tab=waiting")],
		["Later", async () => navigate(page, "/later")],
		["Settings", async () => navigate(page, "/settings/account")],
		["Rules", async () => navigate(page, "/settings/rules")],
		["Team", async () => navigate(page, "/team/people")],
		["Compose", async () => { await navigate(page, "/inbox"); await page.getByRole("button", { name: "Compose", exact: true }).last().click(); await settle(page); }],
	];
	for (const [name, go] of screens) {
		try {
			await go();
		} catch (error) {
			fail(`${size} ${name}: could not open (${String(error).split("\n")[0]})`);
			continue;
		}
		const short = await page.evaluate(fillsWindow);
		if (short) fail(`${size} ${name}: ${short}`);
		const result = await page.evaluate(overlaps, NEEDED);
		const line = `${size} ${name}: ${result.missing ? "no toast showing" : `toast ${JSON.stringify(result.toast)} covers ${result.hits.length ? result.hits.join(", ") : "nothing"}${result.cut.length ? `; cut off: ${result.cut.join(" | ")}` : ""}${result.offScreen ? "; partly off screen" : ""}`}`;
		if (result.missing || result.hits.length || result.cut.length || result.offScreen) fail(line);
		else console.log(`ok   ${line}`);
		if (name === "Compose") {
			await page.getByRole("button", { name: "Close compose", exact: true }).last().click();
			await settle(page);
			const discard = page.getByRole("button", { name: /^Discard/ }).last();
			if (await discard.isVisible().catch(() => false)) await discard.click();
		}
	}

	// A control never moves when a toast comes or goes.
	const compose = page.getByRole("button", { name: "Compose", exact: true }).last();
	const reply = page.getByRole("button", { name: "Reply", exact: true }).last();
	const send = page.locator("[data-compose-surface]").getByRole("button", { name: "Send", exact: true });
	const controls = [
		...(phone ? [["Phone Compose", async () => compose]] : []),
		["Reply button", async () => {
			await rows.first().locator("[data-row-open]").click();
			await settle(page);
			return reply;
		}],
		["Reply Send", async () => {
			await rows.first().locator("[data-row-open]").click();
			await settle(page);
			await reply.click();
			return send;
		}],
		["Compose Send", async () => {
			await compose.click();
			return send;
		}],
	];
	const toastTitle = page.locator("[data-toast-slot] > :not([data-ending-style]) [data-toast-title]").first();
	for (const [name, open] of controls) {
		try {
			if (await page.getByRole("button", { name: "Close compose", exact: true }).last().isVisible()) {
				await page.getByRole("button", { name: "Close compose", exact: true }).last().click();
				await settle(page);
			}
			await navigate(page, "/inbox");
			await rows.first().waitFor();
			await showToast();
			const control = await open();
			await settle(page);
			await control.waitFor();
			await control.scrollIntoViewIfNeeded();
			await toastTitle.waitFor();
			const withToast = await control.boundingBox();
			await page.mouse.move(0, 0);
			await page.clock.fastForward(20_000);
			await settle(page);
			await toastTitle.waitFor({ state: "hidden" });
			const withoutToast = await control.boundingBox();
			const shift = withToast && withoutToast ? Math.max(Math.abs(withToast.y - withoutToast.y), Math.abs(withToast.x - withoutToast.x)) : Infinity;
			if (shift > 1) fail(`${size} ${name}: moved ${shift}px with a toast`);
			else console.log(`ok   ${size} ${name}: stays put with a toast`);
		} catch (error) {
			fail(`${size} ${name}: could not compare positions (${String(error).split("\n")[0]})`);
		}
	}

	// An open reply shows Send whole, when it opens and after a long reply is written.
	try {
		if (await page.getByRole("button", { name: "Close compose", exact: true }).last().isVisible()) {
			await page.getByRole("button", { name: "Close compose", exact: true }).last().click();
			await settle(page);
		}
		await navigate(page, "/inbox");
		await rows.first().locator("[data-row-open]").click();
		await settle(page);
		await reply.click();
		await settle(page);
		await send.waitFor();
		const opened = await page.evaluate(sendVisible);
		if (opened) fail(`${size} open reply: ${opened}`);
		else console.log(`ok   ${size} open reply: Send fully visible`);
		const shellShort = await page.evaluate(fillsWindow);
		if (shellShort) fail(`${size} open reply: ${shellShort}`);
		await page.locator('[contenteditable=true][aria-label="Message body"]').click();
		await page.keyboard.type(Array.from({ length: 24 }, (_, line) => `Line ${line + 1} of a long practice reply.`).join("\n"));
		await settle(page);
		const typed = await page.evaluate(sendVisible);
		if (typed) fail(`${size} long reply: ${typed}`);
		else console.log(`ok   ${size} long reply: Send fully visible`);
		const caret = await page.evaluate(() => {
			const caretRect = getSelection()?.getRangeAt(0).getBoundingClientRect();
			const foot = [...document.querySelectorAll("[data-compose-surface] button")].find((button) => button.textContent?.trim() === "Send")?.closest("form > div");
			return caretRect && foot ? caretRect.bottom <= foot.getBoundingClientRect().top + 1 : false;
		});
		if (!caret) fail(`${size} long reply: the line being typed is under the Send row`);
		else console.log(`ok   ${size} long reply: the line being typed stays above Send`);
		// The practice reply is thrown away, not sent.
		await page.getByRole("button", { name: "Discard", exact: true }).last().click();
		await settle(page);
		await page.getByRole("button", { name: /^Discard/ }).last().click();
		await settle(page);
	} catch (error) {
		fail(`${size} open reply: could not check Send (${String(error).split("\n")[0]})`);
	}
	await context.close();
}
await browser.close();
if (failures.length) {
	console.error(`\n${failures.length} problem(s):\n${failures.join("\n")}`);
	process.exit(1);
}
console.log("\nThe app fills the window, no toast covered or moved anything, and Send stayed in view at every size.");
