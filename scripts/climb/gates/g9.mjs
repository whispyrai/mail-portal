import { inboxPath } from "../lib/browser.mjs";

const LOADS = 20;
const P95_MS = 1_500;
const MAX_CALLS = 6;

const p95 = (values) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1];

export default {
	title: "Cold inbox load, 10k-message mailbox",
	threshold: `list visible at p95 <= ${P95_MS} ms; <= ${MAX_CALLS} API calls before the list shows`,
	async run(ctx) {
		const app = await ctx.largeApp();
		const loads = [];
		for (let index = 0; index < LOADS; index++) {
			const { page, context } = await ctx.page(app);
			try {
				const calls = [];
				page.on("request", (request) => {
					if (new URL(request.url()).pathname.startsWith("/api/")) calls.push(new URL(request.url()).pathname);
				});
				const started = Date.now();
				await page.goto(`${app.baseUrl}${inboxPath(app)}`, { waitUntil: "commit" });
				await page.locator("[data-email-id]").first().waitFor({ timeout: 20_000 });
				loads.push({ ms: Date.now() - started, calls: [...calls] });
			} finally {
				await context.close();
			}
		}
		const times = loads.slice(1).map((load) => load.ms);
		const worstCalls = loads.reduce((worst, load) => (load.calls.length > worst.length ? load.calls : worst), []);
		const value = { p95Ms: p95(times), apiCallsBeforeList: worstCalls.length };
		return {
			status: value.p95Ms <= P95_MS && value.apiCallsBeforeList <= MAX_CALLS ? "pass" : "fail",
			value,
			detail: `${times.length} cold loads in fresh browser contexts (first discarded as warm-up), production build, 10,000 imported messages plus the fixture corpus. Median ${[...times].sort((a, b) => a - b)[Math.floor(times.length / 2)]} ms. Calls before the list on the worst load: ${worstCalls.join(", ")}.`,
		};
	},
};
