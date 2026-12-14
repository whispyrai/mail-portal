import { openInbox } from "../lib/browser.mjs";
import { LIMIT_PX, runLayoutContract } from "../lib/layout-contract.mjs";

/** Layout shift a person did not cause in the last 500 ms (the browser's own `hadRecentInput` rule), summed per moment. */
const LIMIT = 0.01;
const SETTLE_MS = 7_000;
const DRAFT = {
	state: "ready",
	text: "Hi,\n\nThanks for the note. Sunday works for us, and I will send the revised quote today.",
	parts: { greeting: "Hi,", body: [{ kind: "text", text: "Thanks for the note. Sunday works for us, and I will send the revised quote today." }] },
	notes: [],
};

function watchShifts() {
	window.__shifts = [];
	new PerformanceObserver((list) => {
		for (const entry of list.getEntries()) {
			if (entry.hadRecentInput) continue;
			const sources = entry.sources.map((source) => {
				const node = source.node;
				const element = node?.nodeType === 1 ? node : node?.parentElement;
				return element ? `${element.tagName.toLowerCase()}${element.getAttribute("aria-label") ? `[${element.getAttribute("aria-label")}]` : ""} "${(element.textContent ?? "").trim().slice(0, 24)}"` : "?";
			});
			window.__shifts.push({ value: entry.value, sources });
		}
	}).observe({ type: "layout-shift", buffered: false });
}

/** Where these controls are on screen: what the person is about to press. */
const rects = (page, selector) => page.locator(selector).evaluateAll((nodes) => nodes.map((node) => {
	const { top, left } = node.getBoundingClientRect();
	return { top, left };
}));

/**
 * Layout shift misses a control carried by a scroll the page made itself (a scroller clamped as a toast leaves), so a
 * moment that names its `targets` also has those controls stay within a pixel of where they were before it.
 */
const measure = async (page, { act, happened, targets }) => {
	await page.evaluate(() => { window.__shifts = []; });
	const before = targets ? await rects(page, targets) : [];
	await act();
	await page.waitForTimeout(SETTLE_MS);
	const after = targets ? await rects(page, targets) : [];
	const moved = !targets ? 0 : before.length && after.length === before.length
		? Math.max(...before.map((rect, index) => Math.max(Math.abs(rect.top - after[index].top), Math.abs(rect.left - after[index].left))))
		: Infinity;
	const shifts = await page.evaluate(() => window.__shifts);
	return { happened: await happened(), moved, total: shifts.reduce((sum, shift) => sum + shift.value, 0), sources: [...new Set(shifts.flatMap((shift) => shift.sources))].slice(0, 3) };
};
const gone = (page, id) => () => page.locator(`[data-email-id="${id}"]`).isVisible().then((visible) => !visible);

/** A finger dragging a row toward the end edge, through the touch events the phone list reads. */
async function swipe(page, row) {
	const box = await row.boundingBox();
	const cdp = await page.context().newCDPSession(page);
	const y = box.y + box.height / 2;
	const at = (x) => [{ x, y, id: 1 }];
	await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: at(box.x + 40) });
	for (let step = 1; step <= 12; step++) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: at(box.x + 40 + step * (box.width * 0.6) / 12) });
	await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}

async function openReply(page) {
	await page.locator("[data-row-open]").first().click();
	await page.getByRole("button", { name: "Reply", exact: true }).first().click();
	await page.locator("[aria-label='Message body']").waitFor();
}

const MOMENTS = [
	{ name: "archive", act: async (page) => {
		await page.keyboard.press("j");
		await page.waitForTimeout(300);
		const id = await page.evaluate(() => document.activeElement?.closest("[data-email-id]")?.getAttribute("data-email-id"));
		return { act: () => page.keyboard.press("e"), happened: gone(page, id) };
	} },
	{ name: "swipe", phone: true, act: async (page) => {
		const row = page.locator("[data-email-id]").first();
		const id = await row.getAttribute("data-email-id");
		return { act: () => swipe(page, row), happened: gone(page, id) };
	} },
	{ name: "send", act: async (page) => {
		await openReply(page);
		await page.locator("[aria-label='Message body']").click();
		await page.keyboard.type("Confirmed for Sunday, thank you.");
		return { act: () => page.getByRole("button", { name: "Send", exact: true }).click(), happened: () => page.locator("[aria-label='Message body']").isVisible().then((open) => !open) };
	} },
	{ name: "draft arrival", act: async (page) => {
		// The gates' build has no AI: the page is told a draft is coming, and it arrives 3 s after it is asked for.
		await page.route("**/draft-availability**", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ availability: "automatic" }) }));
		await page.route("**/ai/draft", async (route) => {
			await new Promise((resolve) => setTimeout(resolve, 3_000));
			await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(DRAFT) });
		});
		await openReply(page);
		await page.waitForTimeout(1_000);
		const ask = page.getByRole("button", { name: "Draft with AI", exact: true });
		return {
			// Asked for where Reply does not start one itself; the From line and the body's top stay where they were.
			act: async () => { if (await ask.isVisible()) await ask.click(); },
			targets: "[data-compose-surface] [aria-label='From'], [data-compose-surface] [aria-label='Message body']",
			happened: () => page.locator("[aria-label='Message body']").innerText().then((text) => text.includes("Sunday works for us")),
		};
	} },
	{ name: "send toast leaves under a new reply", act: async (page) => {
		await openReply(page);
		await page.locator("[aria-label='Message body']").click();
		await page.keyboard.type("Confirmed for Sunday.");
		await page.getByRole("button", { name: "Send", exact: true }).click();
		await page.locator("[aria-label='Message body']").waitFor({ state: "hidden" });
		// A second reply is begun while the first one's toast is still on screen.
		await page.getByRole("button", { name: "Reply", exact: true }).first().click();
		await page.locator("[aria-label='Message body']").click();
		await page.keyboard.type("One more thing:");
		const toast = page.locator("[data-toast-slot] [data-toast-title]");
		return {
			act: () => toast.first().waitFor({ state: "detached", timeout: 30_000 }).catch(() => {}),
			targets: "[data-compose-surface] [aria-label='Message body']",
			happened: () => toast.count().then((count) => count === 0),
		};
	} },
	{ name: "menu open while mail lands above it", act: async (page) => {
		await page.locator("[data-row-open]").first().click();
		await page.getByRole("button", { name: "Message actions" }).last().click();
		// The menu's choices: menu items, or the buttons of the list the menu shows.
		const choices = "[role='menuitem'], [aria-label='This Message'] button";
		await page.locator(choices).first().waitFor();
		return {
			// Late content (a Brief written, a picture arriving) lands above the button the menu came from.
			act: () => page.evaluate(() => {
				const late = document.createElement("div");
				late.style.height = "64px";
				document.querySelector("section[aria-label='Conversation'] .overflow-y-auto")?.prepend(late);
			}),
			targets: choices,
			happened: () => page.locator(choices).first().isVisible(),
		};
	} },
];

export default {
	title: "Interaction stability",
	threshold: `archive, swipe, send, a draft arriving, a send toast leaving under a new reply and mail landing above an open menu each move the layout by at most ${LIMIT} (summed layout shift outside the 500 ms after an input), and the controls they name by at most 1 px; and in Chromium and WebKit, desktop and phone, no interaction target moves more than ${LIMIT_PX} px while a Brief, a draft, a teammate, pictures, toasts or a selection land (the layout contract)`,
	async run(ctx) {
		const app = await ctx.app();
		const outcomes = [];
		for (const moment of MOMENTS) {
			const viewport = moment.phone ? { width: 390, height: 844, hasTouch: true, isMobile: true } : {};
			const { page, context } = await ctx.page(app, viewport);
			try {
				await page.addInitScript(watchShifts);
				await openInbox(page, app);
				await page.waitForTimeout(1_500);
				const { happened, moved, total, sources } = await measure(page, await moment.act(page));
				const carried = moved ? `; controls moved ${Number.isFinite(moved) ? `${Math.round(moved)} px` : "out of sight"}` : "";
				outcomes.push({ name: moment.name, ok: happened && total <= LIMIT && moved <= 1, why: `${happened ? "" : "the moment did not happen; "}${total.toFixed(4)}${sources.length ? ` from ${sources.join(", ")}` : ""}${carried}` });
			} catch (error) {
				outcomes.push({ name: moment.name, ok: false, why: `could not run: ${String(error.message ?? error).split("\n")[0]}` });
			} finally {
				await context.close();
			}
		}
		// The layout contract on the world's mail (real-v3 under --state): every interaction target holds while late
		// content lands, in both engines, on a desktop and a phone.
		const world = await ctx.world();
		outcomes.push(...await runLayoutContract({
			app: world,
			engines: ["chromium", "webkit"],
			log: ctx.log,
			newContext: async (engine, options) => {
				const { page, context } = await ctx.page(world, { engine, ...options });
				await page.close();
				return context;
			},
		}));
		const passed = outcomes.filter((outcome) => outcome.ok).length;
		return {
			status: passed === outcomes.length ? "pass" : "fail",
			value: `${passed}/${outcomes.length}`,
			detail: outcomes.map((outcome) => `${outcome.name} ${outcome.ok ? "ok" : "FAIL"}: shift ${outcome.why}`).join("; "),
		};
	},
};
