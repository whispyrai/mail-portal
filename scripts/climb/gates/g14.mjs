import { readFileSync } from "node:fs";
import { join } from "node:path";
import { repo, run } from "../lib/runtime.mjs";

export default {
	title: "House lint",
	threshold: "0 violations of the house rule set (eslint.config.mjs) in app/ and the worker-rendered pages",
	async run(ctx) {
		const report = join(ctx.evidence("g14"), "eslint.json");
		const { code, output } = await run(join(repo, "node_modules/.bin/eslint"), ["-f", "json", "-o", report, "app", "workers/routes"]);
		if (code !== 0 && code !== 1) throw new Error(output);
		const files = JSON.parse(readFileSync(report, "utf8"));
		const byLaw = {};
		const where = [];
		for (const file of files) {
			for (const message of file.messages.filter((entry) => entry.ruleId === "no-restricted-syntax")) {
				byLaw[message.message] = (byLaw[message.message] ?? 0) + 1;
				where.push(`${file.filePath.slice(repo.length + 1)}:${message.line}`);
			}
		}
		const count = where.length;
		return {
			status: count === 0 ? "pass" : "fail",
			value: count,
			detail: count ? `${Object.entries(byLaw).sort((a, b) => b[1] - a[1]).map(([law, n]) => `${n} x ${law}`).join(" | ")}. First: ${where.slice(0, 10).join(", ")}` : "clean",
		};
	},
};
