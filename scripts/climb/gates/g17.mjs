import { AxeBuilder } from "@axe-core/playwright";
import { openInbox } from "../lib/browser.mjs";
import { openScreen, screens } from "../lib/routes.mjs";

const TABS = 40;

/** Tab through the inbox and list every focused control that shows no focus indicator. */
async function focusWithoutRing(ctx, app) {
	const { page, context } = await ctx.page(app);
	try {
		await openInbox(page, app);
		const missing = new Set();
		const reached = new Set();
		for (let index = 0; index < TABS; index++) {
			await page.keyboard.press("Tab");
			const focused = await page.evaluate(() => {
				const element = document.activeElement;
				if (!element || element === document.body) return null;
				const style = getComputedStyle(element);
				const visible = (color) => !/rgba\([^)]*,\s*0\)|transparent/.test(color);
				const outline = style.outlineStyle !== "none" && parseFloat(style.outlineWidth) > 0 && visible(style.outlineColor);
				// Tailwind leaves zero-size transparent shadows on every element; only a painted one counts.
				const shadow = style.boxShadow.split(/,(?![^(]*\))/).some((part) => visible(part) && /[1-9]/.test(part.replace(/rgba?\([^)]*\)/, "")));
				const ring = outline || shadow;
				return { ring, label: `${element.tagName.toLowerCase()} "${(element.getAttribute("aria-label") ?? element.textContent ?? "").trim().slice(0, 30)}"` };
			});
			if (focused) reached.add(focused.label);
			if (focused && !focused.ring) missing.add(focused.label);
		}
		return { reached: reached.size, missing: [...missing] };
	} finally {
		await context.close();
	}
}

export default {
	title: "Accessibility",
	threshold: "axe reports 0 serious or critical issues on every route; every control reached by Tab shows a visible focus ring",
	async run(ctx) {
		const app = await ctx.app();
		const perScreen = await Promise.all(screens(app).map(async (screen) => {
			const { page, context } = await openScreen(ctx, app, screen);
			try {
				const { violations } = await new AxeBuilder({ page }).analyze();
				const serious = violations.filter((violation) => violation.impact === "serious" || violation.impact === "critical");
				return { screen: screen.name, issues: serious.reduce((sum, violation) => sum + violation.nodes.length, 0), rules: serious.map((violation) => `${violation.id} x${violation.nodes.length}`) };
			} finally {
				await context.close();
			}
		}));
		const { reached, missing: noRing } = await focusWithoutRing(ctx, app);
		const issues = perScreen.reduce((sum, entry) => sum + entry.issues, 0);
		return {
			status: issues === 0 && noRing.length === 0 ? "pass" : "fail",
			value: { seriousOrCritical: issues, focusWithoutRing: noRing.length },
			detail: `${perScreen.map((entry) => `${entry.screen} ${entry.issues}${entry.rules.length ? ` (${entry.rules.join(", ")})` : ""}`).join("; ")}. Tab x${TABS} through the inbox reached ${reached} controls; focused with no outline or shadow: ${noRing.join(", ") || "none"}.`,
		};
	},
};
