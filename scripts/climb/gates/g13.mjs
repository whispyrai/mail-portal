import { api } from "../lib/runtime.mjs";
import { inboxPath } from "../lib/browser.mjs";

const WINDOW_MS = 60_000;
const SETTLE_MS = 5_000;
const PER_MINUTE = 15;
const TABS_FACTOR = 1.5;

/** Open each path in its own tab of one context, let the first load settle, then count every request for a minute. */
async function idleCount(ctx, app, folders) {
	const { page: first, context } = await ctx.page(app);
	const pages = [first, ...(await Promise.all(folders.slice(1).map(() => context.newPage())))];
	try {
		await Promise.all(pages.map((page, index) => page.goto(`${app.baseUrl}${inboxPath(app, folders[index])}`, { waitUntil: "load" })));
		await first.waitForTimeout(SETTLE_MS);
		const counts = pages.map(() => 0);
		pages.forEach((page, index) => page.on("request", () => counts[index]++));
		await first.waitForTimeout(WINDOW_MS);
		return counts;
	} finally {
		await context.close();
	}
}

export default {
	title: "Idle traffic",
	threshold: `one visible idle tab makes <= ${PER_MINUTE} requests a minute in any folder; 3 tabs make <= ${TABS_FACTOR}x one tab`,
	async run(ctx) {
		const app = await ctx.app();
		const folders = (await api(app.baseUrl, app.cookie, `${app.mailboxPath}/folders`)).map((folder) => folder.id);
		const [perFolder, oneTab, threeTabs] = await Promise.all([
			Promise.all(folders.map((folder) => idleCount(ctx, app, [folder]).then(([count]) => ({ folder, count })))),
			idleCount(ctx, app, ["inbox"]),
			idleCount(ctx, app, ["inbox", "inbox", "inbox"]),
		]);
		const worst = perFolder.reduce((max, entry) => (entry.count > max.count ? entry : max));
		const three = threeTabs.reduce((sum, count) => sum + count, 0);
		const ratio = oneTab[0] === 0 ? (three === 0 ? 1 : Infinity) : three / oneTab[0];
		return {
			status: worst.count <= PER_MINUTE && ratio <= TABS_FACTOR ? "pass" : "fail",
			value: { worstFolderPerMinute: worst.count, worstFolder: worst.folder, threeTabsRatio: Number(ratio.toFixed(2)) },
			detail: `Requests in one idle minute after a ${SETTLE_MS / 1000} s settle, each folder in its own context: ${perFolder.map((entry) => `${entry.folder} ${entry.count}`).join(", ")}. Inbox: one tab ${oneTab[0]}, three tabs in one context ${threeTabs.join("+")} = ${three}.`,
		};
	},
};
