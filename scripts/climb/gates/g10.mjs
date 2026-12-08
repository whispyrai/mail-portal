import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { openInbox } from "../lib/browser.mjs";
import { tree } from "../lib/runtime.mjs";

const LIMIT_KB = 300;

export default {
	title: "Initial JS for the inbox route",
	threshold: `<= ${LIMIT_KB} KB gzip of every script the inbox's first load fetches`,
	async run(ctx) {
		const app = await ctx.app();
		const { page, context } = await ctx.page(app);
		const scripts = new Set();
		page.on("request", (request) => {
			const { pathname } = new URL(request.url());
			if (pathname.endsWith(".js")) scripts.add(pathname);
		});
		try {
			await openInbox(page, app);
			await page.waitForLoadState("networkidle");
		} finally {
			await context.close();
		}
		const sizes = [...scripts].map((path) => ({ path, kb: gzipSync(readFileSync(join(tree, "build/client", path)), { level: 9 }).length / 1024 }));
		const total = sizes.reduce((sum, entry) => sum + entry.kb, 0);
		const largest = sizes.sort((a, b) => b.kb - a.kb).slice(0, 5).map((entry) => `${entry.path} ${entry.kb.toFixed(1)}`);
		return {
			status: total <= LIMIT_KB ? "pass" : "fail",
			value: Math.round(total),
			detail: `${sizes.length} scripts, ${total.toFixed(1)} KB gzip (level 9, from the production build). Largest: ${largest.join(", ")}.`,
		};
	},
};
