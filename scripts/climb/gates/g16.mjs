import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { openInbox } from "../lib/browser.mjs";
import { repo } from "../lib/runtime.mjs";

const SUBJECT = "عرض سعر للحملة الرمضانية";
const COMPOSE_TEXT = "مرحباً، نؤكد موعد التصوير";
const PHYSICAL = /(?<=["'`\s])(?:[a-z0-9-]+:)*-?(?:(?:scroll-)?[mp][lr]-[\w.[\]]+|(?:left|right)-[\d[][\w.[\]/%-]*|border-[lr](?:-[\w/[\].-]+)?|rounded-(?:[lr]|[tb][lr])(?:-[\w[\].]+)?|text-(?:left|right)|float-(?:left|right))(?=["'`\s])/g;

/** Elements under `root` (outside `skip`) whose own text starts (first strong character) in Arabic but resolve left-to-right. */
function wrongDirection(root, skip) {
	const wrong = [];
	let checked = 0;
	const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
	for (let node = walker.nextNode(); node; node = walker.nextNode()) {
		const strong = /[A-Za-z؀-ۿ]/.exec(node.textContent)?.[0];
		if (!strong || !/[؀-ۿ]/.test(strong)) continue;
		const element = node.parentElement;
		if (!element.checkVisibility() || (skip && element.closest(skip))) continue;
		checked++;
		if (!element.matches(":dir(rtl)")) wrong.push(node.textContent.trim().slice(0, 30));
	}
	return { checked, wrong };
}

/** The font families Chromium actually drew a node's glyphs with, and whether each is a web font. */
async function renderedFonts(page, selector) {
	const cdp = await page.context().newCDPSession(page);
	await cdp.send("DOM.enable");
	await cdp.send("CSS.enable");
	const { root } = await cdp.send("DOM.getDocument", { depth: -1, pierce: true });
	const { nodeId } = await cdp.send("DOM.querySelector", { nodeId: root.nodeId, selector });
	if (!nodeId) return [];
	const { fonts } = await cdp.send("CSS.getPlatformFontsForNode", { nodeId });
	return fonts;
}

function physicalClasses() {
	const files = readdirSync(join(repo, "app"), { recursive: true }).filter((path) => path.endsWith(".tsx") && !path.includes(".test."));
	return files.flatMap((path) => (readFileSync(join(repo, "app", path), "utf8").match(PHYSICAL) ?? []).map((token) => `${path}:${token}`));
}

export default {
	title: "RTL",
	threshold: "Arabic subject, sender, snippet, body and composer text resolve right-to-left; no physical-side classes; an Arabic web font draws Arabic",
	async run(ctx) {
		const app = await ctx.app();
		const { page, context } = await ctx.page(app);
		const parts = {};
		let fonts = [];
		try {
			await openInbox(page, app);
			parts.list = await page.evaluate(`(${wrongDirection})(document.querySelector("[data-email-id]").parentElement)`);
			await page.locator("[data-email-id]", { hasText: SUBJECT }).first().click();
			await page.waitForTimeout(3_000);
			const bodyFrame = page.frames().find((frame) => frame !== page.mainFrame());
			parts.body = bodyFrame ? await bodyFrame.evaluate(`(${wrongDirection})(document.body)`) : { checked: 0, wrong: ["no body frame"] };
			parts.thread = await page.evaluate(`(${wrongDirection})(document.body, "[data-email-id], nav, aside")`);
			await page.evaluate(() => {
				const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
				for (let node = walker.nextNode(); node; node = walker.nextNode()) if (/[؀-ۿ]/.test(node.textContent) && node.parentElement.checkVisibility()) return node.parentElement.setAttribute("data-climb-g16", "");
			});
			fonts = await renderedFonts(page, "[data-climb-g16]");
			await page.keyboard.press("Escape");
			await page.keyboard.press("c");
			await page.getByPlaceholder("What’s this about?").fill(COMPOSE_TEXT);
			await page.locator("[aria-label='Message body']").click();
			await page.keyboard.type(COMPOSE_TEXT);
			parts.composer = await page.evaluate(() => {
				const fields = [document.querySelector("input[placeholder='What’s this about?']"), document.querySelector("[aria-label='Message body']")];
				return { checked: fields.length, wrong: fields.filter((field) => !field?.matches(":dir(rtl)")).map((field) => field?.getAttribute("aria-label") ?? field?.getAttribute("placeholder") ?? "missing field") };
			});
		} finally {
			await context.close();
		}
		const physical = physicalClasses();
		const arabicWebFont = fonts.length > 0 && fonts.every((font) => font.isCustomFont || font.glyphCount === 0);
		const wrong = Object.values(parts).reduce((sum, part) => sum + part.wrong.length, 0);
		return {
			status: wrong === 0 && physical.length === 0 && arabicWebFont ? "pass" : "fail",
			value: { wrongDirection: wrong, physicalClasses: physical.length, arabicWebFont },
			detail: `${Object.entries(parts).map(([name, part]) => `${name}: ${part.checked} Arabic text(s), ${part.wrong.length} not rtl${part.wrong.length ? ` (${part.wrong.slice(0, 4).join(" | ")})` : ""}`).join("; ")}. Arabic drawn with: ${fonts.map((font) => `${font.familyName}${font.isCustomFont ? " (web font)" : " (system)"} ${font.glyphCount} glyphs`).join(", ") || "unknown"}. Physical-side classes in app/: ${physical.length} (e.g. ${physical.slice(0, 5).join(", ")}). AI output not checked: the gates' build has no AI binding.`,
		};
	},
};
