// Walks the main screens with a toast showing and fails if the toast covers anything a person needs: a control, a
// link, a field, a heading or the logo, at desktop and phone widths. A toast's words must also never be cut off.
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

const NEEDED = "button, a[href], input, select, textarea, [role=button], [role=tab], [role=link], [role=menuitem], [role=checkbox], [role=searchbox], [contenteditable=true], h1, h2, h3, img, svg[role=img], [data-row-open]";

/** What the toast covers on this screen: every visible, uncovered needed element whose box meets the toast's. */
function overlaps(selector) {
	const toast = document.querySelector("[role=region][aria-label=Notifications] > *");
	if (!toast) return { missing: true };
	const box = toast.getBoundingClientRect();
	const title = toast.querySelector("[data-toast-title]");
	const cut = [title, toast.querySelector("[data-toast-title] ~ p")].filter((node) => node && node.scrollWidth > node.clientWidth + 1).map((node) => node.textContent);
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
	return { toast: { top: Math.round(box.top), bottom: Math.round(box.bottom), left: Math.round(box.left), right: Math.round(box.right) }, hits, cut };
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
const browser = await chromium.launch();
for (const width of [1440, 390]) {
	const phone = width < 500;
	const context = await browser.newContext({ viewport: { width, height: phone ? 844 : 900 }, hasTouch: phone, isMobile: phone });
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
		["Follow Up", async () => navigate(page, "/follow-up")],
		["Later", async () => navigate(page, "/later")],
		["Settings", async () => navigate(page, "/settings/account")],
		["Rules", async () => navigate(page, "/settings/rules")],
		["Team", async () => navigate(page, "/team/people")],
		["Compose", async () => { await navigate(page, "/inbox"); await page.getByRole("button", { name: "Compose", exact: true }).last().click(); await settle(page); }],
		...(phone ? [["Mail menu", async () => { await page.keyboard.press("Escape"); await navigate(page, "/inbox"); await page.getByRole("button", { name: "Mail menu" }).click(); await settle(page); }]] : []),
	];
	for (const [name, go] of screens) {
		try {
			await go();
		} catch (error) {
			failures.push(`${width}px ${name}: could not open (${String(error).split("\n")[0]})`);
			continue;
		}
		const result = await page.evaluate(overlaps, NEEDED);
		const line = `${width}px ${name}: ${result.missing ? "no toast showing" : `toast ${JSON.stringify(result.toast)} covers ${result.hits.length ? result.hits.join(", ") : "nothing"}${result.cut.length ? `; cut off: ${result.cut.join(" | ")}` : ""}`}`;
		console.log(line);
		if (result.missing || result.hits.length || result.cut.length) failures.push(line);
	}

	const compose = page.getByRole("button", { name: "Compose", exact: true }).last();
	const reply = page.getByRole("button", { name: "Reply", exact: true }).last();
	const send = page.locator("[data-compose-surface]").getByRole("button", { name: "Send", exact: true });
	const controls = [
		...(phone ? [["Phone action bar", async () => compose]] : []),
		["Reply Send", async () => {
			await rows.first().locator("[data-row-open]").click();
			await reply.click();
			return send;
		}],
		["Compose Send", async () => {
			await compose.click();
			return send;
		}],
	];
	const toastTitle = page.locator('[role="region"][aria-label="Notifications"] > :not([data-ending-style]):not([data-limited]) [data-toast-title]').first();
	for (const [name, open] of controls) {
		try {
			const closeMenu = page.getByRole("button", { name: "Close mail menu", exact: true }).last();
			if (await closeMenu.isVisible()) await closeMenu.click();
			if (await page.getByRole("button", { name: "Close compose", exact: true }).last().isVisible()) {
				await page.getByRole("button", { name: "Close compose", exact: true }).last().click();
			}
			await navigate(page, "/inbox");
			await rows.first().waitFor();
			await showToast();
			const control = await open();
			await settle(page);
			await control.waitFor();
			await control.scrollIntoViewIfNeeded();
			const withToast = await control.boundingBox();
			await toastTitle.waitFor();
			await page.mouse.move(0, 0);
			await page.clock.fastForward(20_000);
			await settle(page);
			await toastTitle.waitFor({ state: "hidden" });
			const withoutToast = await control.boundingBox();
			const shift = withToast && withoutToast ? Math.abs(withToast.y - withoutToast.y) : Infinity;
			console.log(`${width}px ${name}: moved ${shift}px with a toast`);
			if (shift > 1) failures.push(`${width}px ${name}: moved ${shift}px with a toast`);
		} catch (error) {
			failures.push(`${width}px ${name}: could not compare positions (${String(error).split("\n")[0]})`);
		}
	}
	await context.close();
}
await browser.close();
if (failures.length) {
	console.error(`\n${failures.length} problem(s):\n${failures.join("\n")}`);
	process.exit(1);
}
console.log("\nThe toast covered nothing on any screen.");
