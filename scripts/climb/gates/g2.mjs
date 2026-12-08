import { failNext, liveTexts, openInbox, until } from "../lib/browser.mjs";

const WINDOW_MS = 1_000;

const rowState = (page, id) => page.evaluate((emailId) => {
	const row = document.querySelector(`[data-email-id="${emailId}"]`);
	return row ? row.outerHTML : null;
}, id);

/** Each action forces its first write to answer 500, then waits for a plain message and the row as it was. */
const ACTIONS = [
	{ name: "archive", key: "e" },
	{ name: "trash", key: "#" },
	{ name: "read", key: "u", sameRow: true },
	{ name: "star", key: "s", sameRow: true },
	{ name: "move", panel: async (page) => {
		await page.getByRole("button", { name: "Move to folder" }).click();
		await page.getByRole("button", { name: "Spam", exact: true }).click();
	} },
	{ name: "delete", panel: async (page) => {
		await page.locator("button[aria-label='Move to Trash']:not([data-email-id] *)").first().click();
	} },
];

export default {
	title: "No silent failures",
	threshold: "a forced 500 on archive, trash, move, delete, read and star: 6 of 6 show a plain message and restore the row within 1 s",
	async run(ctx) {
		const app = await ctx.app();
		const outcomes = [];
		for (const action of ACTIONS) {
			const { page, context } = await ctx.page(app);
			try {
				page.on("dialog", (dialog) => dialog.accept());
				await openInbox(page, app);
				let id;
				if (action.panel) {
					const row = page.locator("[data-email-id]").nth(2);
					id = await row.getAttribute("data-email-id");
					await row.click();
					await page.getByRole("button", { name: "Move to folder" }).waitFor();
				} else {
					await page.keyboard.press("j");
					await page.waitForTimeout(200);
					id = await page.evaluate(() => document.activeElement?.closest("[data-email-id]")?.getAttribute("data-email-id"));
				}
				await page.waitForTimeout(400);
				const before = await rowState(page, id);
				const baseline = new Set(await liveTexts(page));
				const forced = await failNext(page, (request) => !/message-viewer-reports|change-feed/.test(request.url()));
				if (action.panel) await action.panel(page);
				else await page.keyboard.press(action.key);
				// Some actions hold the write behind an undo window, so the request may come seconds later.
				const answered = await until(() => forced.answeredAt() !== null, 15_000);
				if (!answered) {
					outcomes.push({ name: action.name, ok: false, why: "no write request was made" });
					continue;
				}
				const start = forced.answeredAt();
				let messageAt = null;
				let restoredAt = null;
				await until(async () => {
					if (messageAt === null && (await liveTexts(page)).some((text) => !baseline.has(text))) messageAt = Date.now();
					const now = await rowState(page, id);
					const restored = action.sameRow ? now === before : now !== null && (await page.locator(`[data-email-id="${id}"]`).isVisible());
					if (restoredAt === null && restored) restoredAt = Date.now();
					return messageAt !== null && restoredAt !== null;
				}, WINDOW_MS + 2_000);
				const message = messageAt && (await liveTexts(page)).find((text) => !baseline.has(text));
				const ok = messageAt !== null && restoredAt !== null && messageAt - start <= WINDOW_MS && restoredAt - start <= WINDOW_MS;
				outcomes.push({ name: action.name, ok, why: `${forced.request()} -> 500; message ${messageAt ? `"${message}" after ${messageAt - start} ms` : "never shown"}; row ${restoredAt ? `as before after ${restoredAt - start} ms` : "not restored"}` });
			} finally {
				await context.close();
			}
		}
		const passed = outcomes.filter((outcome) => outcome.ok).length;
		return {
			status: passed === ACTIONS.length ? "pass" : "fail",
			value: `${passed}/${ACTIONS.length}`,
			detail: outcomes.map((outcome) => `${outcome.name} ${outcome.ok ? "ok" : "FAIL"}: ${outcome.why}`).join("; "),
		};
	},
};
