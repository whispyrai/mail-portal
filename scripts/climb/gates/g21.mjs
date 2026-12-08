import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { repo } from "../lib/runtime.mjs";

export default {
	title: "AI cost",
	threshold: "a replayed month of production-volume traffic projects <= $2 a month of Workers AI + Vectorize across four brands after the free allocation; every feature cached",
	async run() {
		const schema = readdirSync(join(repo, "migrations")).map((name) => readFileSync(join(repo, "migrations", name), "utf8")).join("\n");
		const neurons = /neurons/i.test(schema);
		return {
			status: "not-measured",
			value: null,
			detail: `The AI ledger (migrations/0004_create_ai_cost_controls.sql) records each call's feature, tier, tokens and cost in micro-dollars, ${neurons ? "and now records neurons" : "but not neurons"}, and Vectorize queries and writes are not recorded at all. Pricing a replayed month needs neurons and Vectorize units per call plus a local AI stub that returns recorded usage (the gates' build has no AI binding). Waits for per-call neuron and Vectorize accounting.`,
		};
	},
};
