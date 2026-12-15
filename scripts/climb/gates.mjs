// Machine gates G1-G24 of the mail portal climb scorecard.
// node scripts/climb/gates.mjs [--only G1,G9] [--state <snapshot dir>] --out <file>
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { parseArgs } from "node:util";
import { createContext } from "./lib/context.mjs";

const { values } = parseArgs({ options: {
	only: { type: "string" }, state: { type: "string" }, out: { type: "string" },
	sample: { type: "string" }, full: { type: "boolean" }, snapshots: { type: "string" },
} });
if (!values.out) {
	console.error("usage: node scripts/climb/gates.mjs [--only G1,G9] [--state <snapshot dir>] --out <file>");
	console.error("       node scripts/climb/gates.mjs --only G3R [--sample 600 | --full] [--snapshots <dir>] --out <file>");
	process.exit(2);
}

// Order matters only for shared state: read-only gates on the fixture mailbox run before the ones that change it.
const order = ["G14", "G19", "G10", "G12", "G1", "G3", "G3R", "G16", "G15", "G17", "G18", "G9", "G13", "G11", "G24", "G2", "G4", "G5", "G7", "G6", "G8", "G21", "G22", "G23", "G20"];
const only = values.only ? new Set(values.only.split(",").map((id) => id.trim().toUpperCase())) : null;
const out = resolve(values.out);
const ctx = createContext({ evidence: join(dirname(out), "gates"), snapshot: values.state && resolve(values.state), log: (line) => console.error(`  ${line}`) });
const requestedSample = Number(values.sample ?? 600);
if ((!Number.isSafeInteger(requestedSample) || requestedSample < 1) || (values.full && values.sample !== undefined)) {
	console.error("Use --full or a positive --sample N");
	process.exit(2);
}
ctx.rendering = {
	sample: values.full ? Infinity : requestedSample,
	snapshots: resolve(values.snapshots ?? join(homedir(), "climb/mail/snapshots/real-v9")),
};

const results = [];
const started = Date.now();
try {
	for (const id of order) {
		if (only && !only.has(id)) continue;
		// Real snapshots are private and stay on the box that has them: G3R runs wherever they are.
		if (id === "G3R" && !only?.has(id) && !existsSync(ctx.rendering.snapshots)) continue;
		const gate = (await import(`./gates/${id.toLowerCase()}.mjs`)).default;
		const gateStarted = Date.now();
		console.error(`${id} ${gate.title}`);
		let result;
		try {
			result = await gate.run(ctx);
		} catch (error) {
			result = { status: "not-measured", value: null, detail: `harness error: ${error instanceof Error ? error.stack ?? error.message : error}`.slice(0, 2000) };
		}
		const entry = { gate: id, title: gate.title, threshold: gate.threshold, ...result, ms: Date.now() - gateStarted };
		results.push(entry);
		console.error(`${id} ${entry.status} value=${JSON.stringify(entry.value)} (${(entry.ms / 1000).toFixed(1)} s)`);
	}
} finally {
	await ctx.close();
}
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, `${JSON.stringify({ ranAt: new Date().toISOString(), ms: Date.now() - started, state: values.state ?? "fixture", gates: results }, null, "\t")}\n`);
console.error(`wrote ${out} in ${((Date.now() - started) / 1000).toFixed(0)} s`);
process.exitCode = results.every((entry) => entry.status === "pass") ? 0 : 1;
