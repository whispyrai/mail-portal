import { openScreen, screens } from "../lib/routes.mjs";

const WIDTHS = [390, 768, 1024, 1440];

/** Layout faults on the current screen: page overflow, clipped text, covered controls, sideways-scrolling toolbars. */
function layoutFaults() {
	const faults = [];
	const label = (element) => `${element.tagName.toLowerCase()} "${(element.getAttribute("aria-label") ?? element.textContent ?? "").trim().slice(0, 24)}"`;
	// checkVisibility() defaults to layout boxes and still includes visibility:hidden.
	// At tablet widths the underlying list keeps its box to preserve scroll when a conversation opens.
	const visibility = { visibilityProperty: true };
	const root = document.scrollingElement;
	if (root.scrollWidth > root.clientWidth + 1) faults.push(`page overflows by ${root.scrollWidth - root.clientWidth}px`);
	for (const element of document.querySelectorAll("body *")) {
		if (!element.checkVisibility(visibility)) continue;
		const style = getComputedStyle(element);
		const hasText = [...element.childNodes].some((node) => node.nodeType === 3 && node.textContent.trim());
		const visuallyHidden = element.clientWidth <= 1 || style.clip !== "auto" || style.clipPath !== "none";
		if (hasText && !visuallyHidden && ["hidden", "clip"].includes(style.overflowX) && style.textOverflow !== "ellipsis" && element.scrollWidth > element.clientWidth + 1) faults.push(`clipped ${label(element)}`);
		const toolbar = element.matches("[role=toolbar], header, nav[aria-label]") && ["auto", "scroll"].includes(style.overflowX) && element.scrollWidth > element.clientWidth + 1;
		if (toolbar) faults.push(`sideways-scrolling ${label(element)}`);
	}
	for (const control of document.querySelectorAll("button, a[href], input, select, textarea, [role=button]")) {
		const box = control.getBoundingClientRect();
		if (!control.checkVisibility(visibility) || box.width === 0 || box.bottom < 0 || box.top > innerHeight || box.right < 0 || box.left > innerWidth) continue;
		const [x, y] = [box.left + box.width / 2, box.top + box.height / 2];
		// A control scrolled out of any clipping ancestor is hidden, not covered.
		const clippedAway = (element) => {
			for (let parent = element.parentElement; parent; parent = parent.parentElement) {
				if (getComputedStyle(parent).overflowY === "visible") continue;
				const area = parent.getBoundingClientRect();
				if (y < area.top || y > area.bottom || x < area.left || x > area.right) return true;
			}
			return false;
		};
		if (clippedAway(control)) continue;
		const top = document.elementFromPoint(x, y);
		let layer = top;
		while (layer && !["sticky", "fixed"].includes(getComputedStyle(layer).position)) layer = layer.parentElement;
		// Content scrolling under a sticky bar is the design, not an overlap.
		if (top && !layer && !control.contains(top) && !top.contains(control)) faults.push(`${label(control)} covered by ${label(top)}`);
	}
	return faults;
}

export default {
	title: "Layout probe",
	threshold: `every screen at ${WIDTHS.join(", ")} px, English and Arabic content: no page overflow, nothing clipped, no covered controls, no sideways-scrolling toolbars`,
	async run(ctx) {
		const app = await ctx.app();
		const shots = ctx.evidence("g15");
		const results = [];
		for (const width of WIDTHS) {
			results.push(...(await Promise.all(screens(app).map(async (screen) => {
				const { page, context } = await openScreen(ctx, app, screen, { width, height: width < 768 ? 844 : 900 });
				try {
					const faults = await page.evaluate(layoutFaults);
					if (faults.length) await page.screenshot({ path: `${shots}/${screen.name.replace(/\W+/g, "-")}-${width}.png` });
					return { screen: screen.name, width, faults };
				} finally {
					await context.close();
				}
			}))));
		}
		const failing = results.filter((result) => result.faults.length);
		const faults = failing.reduce((sum, result) => sum + result.faults.length, 0);
		return {
			status: faults === 0 ? "pass" : "fail",
			value: { faults, screensWithFaults: `${failing.length}/${results.length}` },
			detail: `${failing.length ? "" : "No faults. "}${failing.map((result) => `${result.screen}@${result.width}: ${result.faults.slice(0, 3).join("; ")}${result.faults.length > 3 ? ` (+${result.faults.length - 3})` : ""}`).join(" | ")}. Screenshots of failing screens in ${shots}.`,
		};
	},
};
