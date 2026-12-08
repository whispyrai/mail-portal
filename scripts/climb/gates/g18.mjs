import { openInbox } from "../lib/browser.mjs";

const QUERY = "newsletter";
const threadOpen = (page) => page.getByRole("button", { name: "Move to folder" }).isVisible();

/** Each state: how a person enters it, and how to tell it is on screen. */
const STATES = [
	{ name: "thread", enter: (page) => page.locator("[data-email-id]").nth(1).click(), shown: threadOpen },
	{ name: "folder", enter: (page) => page.keyboard.press("g").then(() => page.keyboard.press("a")), shown: (page) => page.locator("a[aria-current=page]", { hasText: "Archive" }).first().isVisible() },
	{ name: "search", enter: async (page) => {
		await page.keyboard.press("/");
		await page.keyboard.type(QUERY);
		await page.keyboard.press("Enter");
	}, shown: (page) => page.locator(`input[value="${QUERY}"]`).first().isVisible() },
	{ name: "selection", enter: (page) => page.getByRole("checkbox", { name: "Select all visible conversations" }).check(), shown: (page) => page.getByText(/\d+ selected/).first().isVisible() },
];

const settle = (page) => page.waitForTimeout(1_200);

export default {
	title: "URL is the state",
	threshold: "open thread, folder, search and selection live in the URL: Back closes, reload restores, a link opens the same view",
	async run(ctx) {
		const app = await ctx.app();
		const outcomes = [];
		for (const state of STATES) {
			const { page, context } = await ctx.page(app);
			try {
				await openInbox(page, app);
				await settle(page);
				const before = page.url();
				await state.enter(page);
				await settle(page);
				const entered = await state.shown(page);
				const url = page.url();
				const checks = { entered, inUrl: url !== before };
				await page.reload();
				await settle(page);
				checks.reload = await state.shown(page);
				const fresh = await context.newPage();
				await fresh.goto(url);
				await settle(fresh);
				checks.link = await state.shown(fresh);
				await fresh.close();
				await page.goBack();
				await settle(page);
				checks.back = page.url() === before && !(await state.shown(page));
				outcomes.push({ name: state.name, checks, ok: Object.values(checks).every(Boolean) });
			} finally {
				await context.close();
			}
		}
		const passed = outcomes.filter((outcome) => outcome.ok).length;
		return {
			status: passed === STATES.length ? "pass" : "fail",
			value: `${passed}/${STATES.length}`,
			detail: outcomes.map((outcome) => `${outcome.name} ${outcome.ok ? "ok" : "FAIL"} (${Object.entries(outcome.checks).map(([check, ok]) => `${check} ${ok ? "yes" : "no"}`).join(", ")})`).join("; "),
		};
	},
};
