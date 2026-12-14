import { failNext, openInbox } from "../lib/browser.mjs";
import { api } from "../lib/runtime.mjs";

const LIMIT_MS = 100;
const SERVER_DELAY_MS = 1_500;

const ACTIONS = [
	{ name: "archive", key: "e", leaves: true },
	{ name: "read", key: "u" },
	{ name: "done", panel: true, leaves: true },
];

/** Time from the user's input until the row leaves the list or its state changes (class-only focus and selection styling ignored), measured inside the page. */
const watchRow = (page, id, leaves) => page.evaluate(([emailId, leaves]) => {
	const selector = `[data-email-id="${emailId}"]`;
	const snapshot = () => {
		const row = document.querySelector(selector);
		if (!row?.checkVisibility()) return null;
		return leaves ? "present" : row.outerHTML.replace(/ class="[^"]*"/g, "");
	};
	const before = snapshot();
	window.__g11 = { inputAt: null, changedAt: null };
	const mark = () => { window.__g11.inputAt ??= performance.now(); };
	document.addEventListener("keydown", mark, { capture: true, once: true });
	document.addEventListener("climb-g11-input", mark, { once: true });
	const tick = () => {
		if (window.__g11.inputAt !== null && snapshot() !== before) window.__g11.changedAt = performance.now();
		else requestAnimationFrame(tick);
	};
	requestAnimationFrame(tick);
}, [id, leaves]);

export default {
	title: "Triage feel",
	threshold: `e, read and Done change the row within ${LIMIT_MS} ms, before the server replies (writes held ${SERVER_DELAY_MS} ms, then 500)`,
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
					// Already read, so opening it sends nothing first: Done starts from the state the panel read.
					id = await page.locator("[data-email-id]").nth(2).getAttribute("data-email-id");
					await api(app.baseUrl, app.cookie, `${app.mailboxPath}/commands`, { method: "POST", body: { command: { kind: "read", read: true }, conversationIds: [id] } });
					await openInbox(page, app);
					await page.locator(`[data-email-id="${id}"]`).click();
					await page.getByRole("button", { name: "Close", exact: true }).waitFor();
				} else {
					await page.keyboard.press("j");
					await page.waitForTimeout(300);
					id = await page.evaluate(() => document.activeElement?.closest("[data-email-id]")?.getAttribute("data-email-id"));
				}
				await page.waitForTimeout(300);
				const held = await failNext(page, (request) => !/message-viewer-reports|change-feed/.test(request.url()), { delayMs: SERVER_DELAY_MS });
				await watchRow(page, id, action.leaves);
				if (action.panel) {
					const done = page.locator("button[aria-keyshortcuts=E]:not([data-email-id] *)");
					await done.evaluate((button) => button.addEventListener("pointerdown", () => document.dispatchEvent(new Event("climb-g11-input")), { once: true }));
					await done.click();
				} else await page.keyboard.press(action.key);
				await page.waitForFunction(() => window.__g11.changedAt !== null, null, { timeout: SERVER_DELAY_MS + 3_000 }).catch(() => {});
				const { inputAt, changedAt } = await page.evaluate(() => window.__g11);
				const ms = changedAt === null ? null : Math.round(changedAt - inputAt);
				outcomes.push({ name: action.name, ms, ok: ms !== null && ms <= LIMIT_MS, write: held.request() });
			} finally {
				await context.close();
			}
		}
		const passed = outcomes.filter((outcome) => outcome.ok).length;
		return {
			status: passed === ACTIONS.length ? "pass" : "fail",
			value: `${passed}/${ACTIONS.length}`,
			detail: outcomes.map((outcome) => `${outcome.name} ${outcome.ok ? "ok" : "FAIL"}: row ${outcome.ms === null ? "never changed" : `changed after ${outcome.ms} ms`}${outcome.write ? ` (write ${outcome.write})` : " (no write seen)"}`).join("; "),
		};
	},
};
