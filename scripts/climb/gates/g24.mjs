import { openInbox } from "../lib/browser.mjs";

/** Layout shift a person did not cause in the last 500 ms (the browser's own `hadRecentInput` rule), summed per moment. */
const LIMIT = 0.01;
const SETTLE_MS = 7_000;
const DRAFT = { state: "ready", body: "<p>Hi,</p><p>Thanks for the note. Sunday works for us, and I will send the revised quote today.</p><p>Best,</p>", text: "Hi,\n\nThanks for the note. Sunday works for us, and I will send the revised quote today.\n\nBest,", notes: [] };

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

const measure = async (page, { act, happened }) => {
	await page.evaluate(() => { window.__shifts = []; });
	await act();
	await page.waitForTimeout(SETTLE_MS);
	const shifts = await page.evaluate(() => window.__shifts);
	return { happened: await happened(), total: shifts.reduce((sum, shift) => sum + shift.value, 0), sources: [...new Set(shifts.flatMap((shift) => shift.sources))].slice(0, 3) };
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
		await page.locator("[data-row-open]").first().click();
		await page.waitForTimeout(1_000);
		return {
			act: () => page.getByRole("button", { name: "Reply", exact: true }).first().click(),
			happened: () => page.locator("[aria-label='Message body']").innerText().then((text) => text.includes("Sunday works for us")),
		};
	} },
];

export default {
	title: "Interaction stability",
	threshold: `archive, swipe, send and a draft arriving each move the layout by at most ${LIMIT} (summed layout shift outside the 500 ms after an input)`,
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
				const { happened, total, sources } = await measure(page, await moment.act(page));
				outcomes.push({ name: moment.name, ok: happened && total <= LIMIT, why: `${happened ? "" : "the moment did not happen; "}${total.toFixed(4)}${sources.length ? ` from ${sources.join(", ")}` : ""}` });
			} catch (error) {
				outcomes.push({ name: moment.name, ok: false, why: `could not run: ${String(error.message ?? error).split("\n")[0]}` });
			} finally {
				await context.close();
			}
		}
		const passed = outcomes.filter((outcome) => outcome.ok).length;
		return {
			status: passed === MOMENTS.length ? "pass" : "fail",
			value: `${passed}/${MOMENTS.length}`,
			detail: outcomes.map((outcome) => `${outcome.name} ${outcome.ok ? "ok" : "FAIL"}: shift ${outcome.why}`).join("; "),
		};
	},
};
