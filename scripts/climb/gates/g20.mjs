import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { copyRepo, run, work } from "../lib/runtime.mjs";

// Frozen at v0 (2026-12-08): neither count may grow.
const BASELINE = { sourceRegexTests: 123, filesOver800Lines: 47 };
const BRANDS = ["whispyr", "wiser", "marquista", "1997visuals"];
const VERIFIERS = ["test:playwright:folder-create", "test:playwright:attachment-retry", "test:playwright:email-body", "test:playwright:polish-journey"];

function sourceFiles(root) {
	return ["app", "workers", "shared", "scripts"].flatMap((dir) => readdirSync(join(root, dir), { recursive: true }).filter((path) => /\.(ts|tsx|mjs)$/.test(path)).map((path) => join(root, dir, path)));
}

export default {
	title: "Repo",
	threshold: `npm test 0 failures, tsc -b clean, 4 brand builds, Playwright verifiers pass; source-regex tests <= ${BASELINE.sourceRegexTests} and files over 800 lines <= ${BASELINE.filesOver800Lines}`,
	async run(ctx) {
		const root = join(work, "repo-check");
		await copyRepo(root, { hardlinked: true });
		const steps = [];
		const step = async (name, command, args, env) => {
			const started = Date.now();
			const result = await run(command, args, { cwd: root, env, timeout: 1_200_000 });
			const summary = name === "npm test" ? (/# fail (\d+)/.exec(result.output)?.[0] ?? "") + " " + (/# pass (\d+)/.exec(result.output)?.[0] ?? "") : "";
			steps.push({ name, ok: result.code === 0, seconds: Math.round((Date.now() - started) / 1000), summary: summary.trim(), tail: result.code === 0 ? "" : result.output.slice(-600) });
			ctx.log(`${name}: ${result.code === 0 ? "ok" : `exit ${result.code}`}`);
		};
		await step("npm test", "npm", ["test"]);
		await step("tsc -b", "sh", ["-c", "npx react-router typegen && npx tsc -b"]);
		for (const brand of BRANDS) await step(`build ${brand}`, "node", ["scripts/run-environment-artifact.mjs", brand, "build"]);
		const port = String(ctx.port());
		for (const verifier of VERIFIERS) await step(verifier, "npm", ["run", verifier], { VERIFY_PORT: port });
		const files = sourceFiles(root);
		const sourceRegexTests = files.filter((path) => path.endsWith(".test.ts") && readFileSync(path, "utf8").includes("readFileSync")).length;
		const filesOver800Lines = files.filter((path) => readFileSync(path, "utf8").split("\n").length > 800).length;
		const failed = steps.filter((entry) => !entry.ok);
		const grew = [sourceRegexTests > BASELINE.sourceRegexTests && "source-regex tests grew", filesOver800Lines > BASELINE.filesOver800Lines && "files over 800 lines grew"].filter(Boolean);
		return {
			status: failed.length === 0 && grew.length === 0 ? "pass" : "fail",
			value: { failedSteps: failed.length, sourceRegexTests, filesOver800Lines },
			detail: `${steps.map((entry) => `${entry.name} ${entry.ok ? "ok" : "FAILED"} (${entry.seconds} s${entry.summary ? `, ${entry.summary}` : ""})`).join("; ")}. ${grew.join("; ")}${failed.map((entry) => ` | ${entry.name}: ${entry.tail}`).join("")}`,
		};
	},
};
