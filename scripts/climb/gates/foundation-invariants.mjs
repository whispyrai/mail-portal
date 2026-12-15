#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { globSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const suites = [
	["G1", "command-inverse"],
	["G2", "message-understanding"],
	["C1", "list-membership-equals-spec"],
	["C2", "every-operation-has-a-row"],
	["C3", "every-ai-claim-cited"],
	["S1", "no-layout-shift-on-interaction"],
	["S2", "every-message-part-survives"],
	["S3", "one-vocabulary"],
];

const args = process.argv.slice(2);
const requested = args.length === 0 ? suites.map(([id]) => id) : args;
if (requested.some((id) => !suites.some(([foundation]) => id === foundation))) {
	console.error("Usage: node scripts/climb/gates/foundation-invariants.mjs [G1 G2 C1 C2 C3 S1 S2 S3]");
	process.exit(2);
}

const results = suites.filter(([id]) => requested.includes(id)).map(([foundation, suite]) => {
	const files = suite ? ["app", "workers", "shared", "scripts"].flatMap((dir) =>
		globSync(`${dir}/**/${suite}{,-snapshot,-synthetic}.test.{ts,tsx,mjs,js}`, { cwd: root }),
	).sort() : [];
	if (files.length === 0) return { foundation, suite, status: "not built", files };

	const run = spawnSync(process.execPath, ["--experimental-strip-types", "--test", ...files], {
		cwd: root,
		stdio: ["ignore", 2, 2],
	});
	if (run.error) console.error(run.error.message);
	return { foundation, suite, status: run.status === 0 ? "pass" : "fail", files };
});

console.log(JSON.stringify({ green: results.filter(({ status }) => status === "pass").map(({ foundation }) => foundation), foundations: results }, null, 2));
process.exitCode = results.some(({ status }) => status === "fail") ? 1 : 0;
