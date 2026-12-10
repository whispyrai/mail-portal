import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { readManifest } from "../lib/render-corpus.mjs";
import { mergeResults } from "../lib/render-results.mjs";

const runner = new URL("../lib/render-brand.mjs", import.meta.url);

function allocation(brands, sample) {
	const total = brands.reduce((sum, brand) => sum + brand.size, 0);
	if (sample >= total) return brands.map(({ size }) => size);
	const quotas = brands.map(({ size }) => size / total * sample);
	const picks = quotas.map((q, index) => Math.min(brands[index].size, Math.max(sample >= brands.length ? 1 : 0, Math.floor(q))));
	let assigned = picks.reduce((sum, n) => sum + n, 0);
	while (assigned !== sample) {
		const add = assigned < sample;
		const candidates = brands.map((_, i) => i).filter((i) => add ? picks[i] < brands[i].size : picks[i] > 1);
		candidates.sort((a, b) => add ? quotas[b] - picks[b] - (quotas[a] - picks[a]) : picks[b] - quotas[b] - (picks[a] - quotas[a]));
		picks[candidates[0]] += add ? 1 : -1;
		assigned += add ? 1 : -1;
	}
	return picks;
}

function runBrand(settings, work) {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [runner.pathname, JSON.stringify(settings)], {
			stdio: ["ignore", "inherit", "inherit"],
			env: { ...process.env, CLIMB_BRAND: settings.brand, CLIMB_GATES_WORK: work, CLIMB_GATES_REAL_SNAPSHOT: "1" },
		});
		child.on("error", reject);
		child.on("exit", (code) => {
			if (code !== 0) reject(new Error(`Brand process exited (${code})`));
			else {
				try {
					resolve(JSON.parse(readFileSync(settings.output, "utf8")));
				} catch (error) {
					reject(error);
				}
			}
		});
	});
}

export default {
	title: "Every real body renders",
	threshold: "No rendering failures in measured variants. Any missing Chromium render is incomplete coverage.",
	async run(ctx) {
		const { sample, snapshots } = ctx.rendering;
		const brands = readdirSync(snapshots).filter((name) => name.endsWith(".tar.zst")).map((name) => {
			const brand = basename(name, ".tar.zst");
			const manifest = readManifest(snapshots, brand);
			return { brand, size: Object.values(manifest.counts).reduce((sum, count) => sum + count, 0) };
		}).sort((a, b) => b.size - a.size);
		if (!brands.length) throw new Error("No snapshot archives found");
		const scratch = resolve(process.env.CLIMB_GATES_WORK ?? join(homedir(), "climb/mail/scratch/rendering/work"));
		const port = Number(process.env.CLIMB_GATES_PORT ?? 5491);
		const parallel = Number(process.env.CLIMB_G3R_WORKERS ?? 8);
		const consoleOnly = process.env.CLIMB_G3R_CONSOLE_ONLY === "1";
		if (!Number.isSafeInteger(parallel) || parallel < 1) throw new Error("CLIMB_G3R_WORKERS must be a positive integer");
		const shots = ctx.evidence("g3r");
		const picks = allocation(brands, sample);
		const results = [];
		for (const [index, { brand }] of brands.entries()) {
			if (!picks[index]) continue;
			const work = join(scratch, brand);
			mkdirSync(work, { recursive: true, mode: 0o700 });
			const output = join(shots, `${brand}.json`);
			const result = await runBrand({ brand, count: picks[index], snapshots, shots, port, parallel, output, consoleOnly }, work);
			ctx.log(`${brand} ${result.completedPerEngine?.chromium ?? 0}/${picks[index]} Chromium message attempts, ${(result.ms / 1000).toFixed(1)} s`);
			results.push(result);
		}
		const summary = mergeResults(results);
		const failed = Object.values(summary.classes).some((item) => item.renders > 0);
		const incomplete = results.some((result) => result.error) || summary.classes.unmeasured.renders > 0;
		const coverage = results.map(({ times, classes, ...rest }) => rest);
		return {
			status: incomplete ? "not-measured" : failed ? "fail" : "pass",
			value: { corpus: brands.reduce((sum, brand) => sum + brand.size, 0), selected: picks.reduce((sum, n) => sum + n, 0), renders: summary.renderCount, classes: Object.fromEntries(Object.entries(summary.classes).map(([name, value]) => [name, value.renders])) },
			measurement: { ...summary, coverage, workers: parallel, snapshots, checks: consoleOnly ? "console-and-csp-only" : "all", source: process.env.CLIMB_GATES_SOURCE ?? "working tree" },
			detail: `Per-brand results and screenshots in ${shots}`,
		};
	},
};
