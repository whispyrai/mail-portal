import { unlinkSync } from "node:fs";

export const CLASSES = [
	"blank", "zeroHeight", "cutOff", "gap", "pageOverflow", "frameOverflow", "tinyText",
	"brokenImages", "pendingImages", "offOriginImages", "blockedImagesShowing", "literalMarkup",
	"lowContrast", "consoleErrors", "cspErrors", "slow", "unmeasured",
];

const key = (item) => `${item.brand}/${item.mailbox}/${item.id}`;
function rank(a, b) {
	return b.score - a.score || key(a).localeCompare(key(b)) ||
		(a.variant ?? "").localeCompare(b.variant ?? "");
}
function top(list) {
	const seen = new Set();
	return list.sort(rank).filter((item) => {
		const value = key(item);
		if (seen.has(value)) return false;
		seen.add(value);
		return true;
	}).slice(0, 3);
}
const counts = () => Object.fromEntries(CLASSES.map((name) => [name, { renders: 0, messages: 0, examples: [] }]));

export function collectResults(shots) {
	const classes = counts();
	const ids = Object.fromEntries(CLASSES.map((name) => [name, new Set()]));
	const variants = {};
	const times = [];
	const paints = [];
	// Not failures: the sender's own small print and colours, kept apart so the classes count only what we drew.
	const notes = { senderTinyText: new Set(), senderLowContrast: new Set() };
	let next = 0;
	return {
		async record(row, variant, detail, page, target) {
			const lane = variants[variant] ??= { renders: 0, frameProbed: 0, imageMode: {}, appMode: {}, unsettled: 0, unknownContrastNodes: 0, classes: {} };
			const { metrics, findings, ms, painted, parent, images, ready, timed } = detail;
			if (parent) {
				lane.renders++;
				if (metrics) lane.frameProbed++;
				lane.imageMode[images] = (lane.imageMode[images] ?? 0) + 1;
				const app = parent.appMode ?? "unknown";
				lane.appMode[app] = (lane.appMode[app] ?? 0) + 1;
				if (!ready) lane.unsettled++;
				lane.unknownContrastNodes += metrics?.unknownContrast ?? 0;
				if (timed) {
					times.push(ms);
					paints.push(painted ?? ms);
				}
				if (metrics?.senderMinimumFont != null && metrics.senderMinimumFont < 9) notes.senderTinyText.add(key(row));
				if (metrics?.senderMinimumContrast != null && metrics.senderMinimumContrast < 3) notes.senderLowContrast.add(key(row));
			}
			const evicted = new Set();
			const example = { ...row, variant, screenshot: null };
			const candidates = [];
			for (const [name, score] of Object.entries(findings)) {
				const group = classes[name];
				group.renders++;
				ids[name].add(key(row));
				lane.classes[name] = (lane.classes[name] ?? 0) + 1;
				if (name === "consoleErrors") (group.reasons ??= {})[detail.reason] = (group.reasons[detail.reason] ?? 0) + 1;
				const prior = group.examples;
				const candidate = { ...example, score, ...(detail.reason ? { reason: detail.reason } : {}) };
				group.examples = top([...prior, candidate]);
				if (group.examples.includes(candidate)) candidates.push(candidate);
				for (const item of prior) if (!group.examples.includes(item) && item.screenshot) evicted.add(item.screenshot);
			}
			if (candidates.length && page) {
				const screenshot = `${shots}/${row.brand}-${row.id}-${next++}.png`;
				try {
					await target?.evaluate((el) => el.scrollIntoView({ block: "nearest" }), undefined, { timeout: 500 }).catch(() => {});
					await page.screenshot({ path: screenshot, timeout: 3_000, animations: "disabled" });
					for (const candidate of candidates) candidate.screenshot = screenshot;
					if (!candidates.some((c) => Object.values(classes).some((group) => group.examples.includes(c)))) evicted.add(screenshot);
				} catch {
					for (const candidate of candidates) candidate.screenshotError = "Screenshot did not finish";
				}
			}
			for (const path of evicted) {
				if (!Object.values(classes).some((group) => group.examples.some((item) => item.screenshot === path))) {
					try { unlinkSync(path); } catch (error) { if (error.code !== "ENOENT") throw error; }
				}
			}
		},
		summary() {
			for (const name of CLASSES) classes[name].messages = ids[name].size;
			return { classes, variants, times, paints, notes: Object.fromEntries(Object.entries(notes).map(([name, set]) => [name, set.size])) };
		},
	};
}

export function mergeResults(brands) {
	const classes = counts();
	for (const result of brands) {
		for (const name of CLASSES) {
			const datum = result.classes?.[name];
			if (!datum) continue;
			classes[name].renders += datum.renders;
			classes[name].messages += datum.messages;
			for (const [reason, count] of Object.entries(datum.reasons ?? {})) (classes[name].reasons ??= {})[reason] = (classes[name].reasons[reason] ?? 0) + count;
			classes[name].examples = top([...classes[name].examples, ...datum.examples]);
		}
	}
	const notes = {};
	for (const result of brands) for (const [name, count] of Object.entries(result.notes ?? {})) notes[name] = (notes[name] ?? 0) + count;
	const spread = (name) => {
		const times = brands.flatMap((result) => result[name] ?? []).sort((a, b) => a - b);
		const p = (n) => times[Math.ceil(n * times.length) - 1] ?? null;
		return { p50: p(0.5), p95: p(0.95), max: times.at(-1) ?? null };
	};
	return { classes, notes, renderCount: brands.reduce((sum, result) => sum + (result.times?.length ?? 0), 0), firstPaintMs: spread("paints"), settleMs: spread("times") };
}
