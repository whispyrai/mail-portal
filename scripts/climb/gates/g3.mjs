import { bodyFixtures } from "../lib/corpus.mjs";

const PARALLEL = 6;
const REPORT_WAIT_MS = 9_000;
const FALLBACK_FIXTURES = new Set(["empty-body", "whitespace-body", "attachment-only"]);
const FALLBACK_TEXT = /no (message )?(body|content|text)|empty message|nothing to show|can.?t (be )?(display|show)/i;
const PROBES = { ".probe-head": ["color", "fontSize", "textAlign"], ".probe-cta": ["color", "backgroundColor"], ".probe-hidden": ["display"] };

/** Computed styles of the probe elements in a document, keyed by selector. */
const probeStyles = (probes) => Object.fromEntries(Object.entries(probes).map(([selector, properties]) => {
	const element = document.querySelector(selector);
	return [selector, element ? Object.fromEntries(properties.map((property) => [property, getComputedStyle(element)[property]])) : null];
}));

/** What the same HTML looks like rendered on its own at the frame's width: the baseline a CSS fixture must match. */
async function baseline(browser, html, width) {
	const page = await browser.newPage({ viewport: { width, height: 800 } });
	try {
		await page.setContent(html, { waitUntil: "load" });
		return await page.evaluate(probeStyles, PROBES);
	} finally {
		await page.close();
	}
}

async function check(ctx, app, fixture, shots) {
	const emailId = app.ids[`body-${fixture.name}@climb.example`];
	const { page, context } = await ctx.page(app);
	try {
		const report = page.waitForRequest((request) => request.url().includes("message-viewer-reports") && request.method() === "POST", { timeout: REPORT_WAIT_MS }).then((request) => request.postDataJSON(), () => null);
		await page.goto(`${app.baseUrl}/mailbox/${encodeURIComponent(app.mailbox)}/open/${emailId}`);
		const outcome = (await report)?.outcome ?? "no report";
		const problems = [];
		if (outcome !== "rendered") problems.push(outcome);
		if (FALLBACK_FIXTURES.has(fixture.name) && !(await page.getByText(FALLBACK_TEXT).first().isVisible().catch(() => false))) problems.push("no visible fallback");
		if (fixture.css) {
			const frameElement = page.locator("iframe").first();
			const frame = await (await frameElement.elementHandle())?.contentFrame();
			const width = Math.round((await frameElement.boundingBox())?.width ?? 0);
			const actual = frame ? await frame.evaluate(probeStyles, PROBES) : null;
			const expected = await baseline(await ctx.browser(), fixture.html, width);
			for (const [selector, styles] of Object.entries(expected)) {
				for (const [property, value] of Object.entries(styles ?? {})) {
					const got = actual?.[selector]?.[property] ?? "missing";
					if (got !== value) problems.push(`${selector} ${property} ${got} vs ${value}`);
				}
			}
		}
		if (problems.length) await page.screenshot({ path: `${shots}/${fixture.name}.png`, fullPage: true });
		return { name: fixture.name, outcome, problems };
	} finally {
		await context.close();
	}
}

export default {
	title: "Every body renders",
	threshold: "0 blank or never_reported across the body corpus; a visible fallback where a body cannot render; CSS-dependent fixtures match their standalone render",
	async run(ctx) {
		const app = await ctx.app();
		const shots = ctx.evidence("g3");
		const fixtures = bodyFixtures();
		const results = [];
		let next = 0;
		await Promise.all(Array.from({ length: PARALLEL }, async () => {
			while (next < fixtures.length) results.push(await check(ctx, app, fixtures[next++], shots));
		}));
		const failed = results.filter((result) => result.problems.length);
		const outcomes = results.reduce((counts, result) => ({ ...counts, [result.outcome]: (counts[result.outcome] ?? 0) + 1 }), {});
		const notRendered = results.filter((result) => ["blank", "never_reported"].includes(result.outcome)).length;
		return {
			status: failed.length === 0 ? "pass" : "fail",
			value: { failing: failed.length, blankOrNeverReported: notRendered, of: results.length },
			detail: `Viewer reports: ${Object.entries(outcomes).map(([outcome, count]) => `${outcome} ${count}`).join(", ")}. Failing: ${failed.map((result) => `${result.name} (${result.problems.slice(0, 3).join("; ")})`).join(", ") || "none"}. Screenshots in ${shots}.`,
		};
	},
};
