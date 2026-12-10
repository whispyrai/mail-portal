import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { chromium } from "playwright";
import { sampleMessages } from "./render-corpus.mjs";
import { probeFrame, probeParent } from "./render-probe.mjs";
import { mergeResults } from "./render-results.mjs";
import { isPlaywrightServiceWorkerError } from "./render-viewer.mjs";

let browser;
before(async () => { browser = await chromium.launch(); });
after(async () => { await browser?.close(); });

test("reads actual layout in an opaque sandbox, including content outside the root", async () => {
	const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
	try {
		await page.setContent('<iframe sandbox style="height:100px;width:180px;border:0"></iframe>');
		const iframe = page.locator("iframe");
		await iframe.evaluate((el) => {
			el.srcdoc = `<!doctype html><style>
				html,body { margin: 0; overflow:hidden; background:white }
				#mail-root { position:relative; height:40px }
				.cut { position:absolute; top:140px; width:240px }
				.small { zoom:.5; font-size:16px; color:#aaa }
				.hidden { display:none; font-size:1px }
				</style><main id="mail-root"><div class="small">&amp;lt;div&amp;gt;</div>
					<div class="hidden">invisible</div><div class="cut">Clipped content</div>
					<img src="data:image/png;base64,invalid" width="12" height="12">
				</main>`;
		});
		const frame = await (await iframe.elementHandle()).contentFrame();
		await frame.waitForSelector(".small");
		assert.equal(await iframe.evaluate((el) => el.contentDocument), null);
		const parent = await iframe.evaluate(probeParent);
		const probe = await frame.evaluate(probeFrame, parent);
		assert.equal(parent.height, 100);
		assert.ok(probe.bottom >= 150);
		assert.equal(probe.sideways, 60);
		assert.equal(probe.minimumFont, 8);
		assert.ok(probe.minimumContrast < 3);
		assert.equal(probe.broken, 1);
		assert.equal(probe.markup, 2);
	} finally {
		await page.close();
	}
});

test("does not score low contrast over an unknown image background as a solid color", async () => {
	const page = await browser.newPage();
	try {
		await page.setContent('<main style="background:linear-gradient(black,white);color:#aaa">Text</main>');
		const probe = await page.evaluate(probeFrame, { width: 1280, height: 720, backdrop: "white" });
		assert.equal(probe.minimumContrast, null);
		assert.equal(probe.unknownContrast, 1);
	} finally {
		await page.close();
	}
});

test("separates Playwright's opaque-frame error from a viewer exception", async () => {
	const page = await browser.newPage({ serviceWorkers: "block" });
	try {
		const url = "http://127.0.0.1:5494/fixture";
		await page.route(url, (route) => route.fulfill({
			contentType: "text/html",
			body: '<iframe sandbox="allow-scripts" srcdoc="&lt;script&gt;throw new Error(\'fixture failure\')&lt;/script&gt;"></iframe>',
		}));
		const errors = [];
		page.on("pageerror", (error) => errors.push(error));
		await page.goto(url);
		assert.ok(errors.some(isPlaywrightServiceWorkerError));
		const viewerError = errors.find((error) => error.message === "fixture failure");
		assert.ok(viewerError);
		assert.equal(isPlaywrightServiceWorkerError(viewerError), false);
	} finally {
		await page.close();
	}
});

test("sampling is fixed and covers small strata before drawing more from a large one", () => {
	const rows = Array.from({ length: 10 }, (_, n) => ({
		mailbox: "box", id: String(n), sender: n === 9 ? "one@rare.example" : "one@common.example", folder_id: "inbox",
	}));
	const sample = sampleMessages(rows, 2);
	assert.ok(sample.some((row) => row.id === "9"));
	assert.deepEqual(sampleMessages(rows.toReversed(), 2), sample);
	assert.equal(sampleMessages(rows, 200).length, 10);
});

test("reports render counts separately from distinct message counts and ranks examples", () => {
	const entries = [
		{ classes: { blank: { renders: 3, messages: 1, examples: [{ brand: "a", id: "1", score: 2 }] } }, times: [4, 8, 2] },
		{ classes: { blank: { renders: 2, messages: 2, examples: [{ brand: "b", id: "1", score: 3 }, { brand: "b", id: "2", score: 1 }] } }, times: [7, 9] },
	];
	const result = mergeResults(entries);
	assert.deepEqual(result.classes.blank.examples.map(({ score }) => score), [3, 2, 1]);
	assert.equal(result.classes.blank.renders, 5);
	assert.equal(result.classes.blank.messages, 3);
	assert.equal(result.renderCount, 5);
	assert.equal(result.settleMs.p95, 9);
});
