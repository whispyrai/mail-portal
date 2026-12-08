import type { Env } from "../../types.ts";
import { resolveAiCostControlConfig } from "../ai-cost-control.ts";
import { MICROS_PER_NEURON, NEURON_RATES, neuronCount } from "./model-rates.ts";

export const MONTHLY_AI_LIMIT_USD = 2;
export const DAILY_FREE_NEURONS = 10_000;
export const BRAND_DAILY_FREE_NEURONS = DAILY_FREE_NEURONS / 4;
export const NEURON_USD = MICROS_PER_NEURON / 1e6;
export const VECTOR_DIMENSIONS = 1024;

export function pricedNeurons(days: number[], freePerDay: number) {
	return days.reduce((sum, n) => sum + Math.max(0, n - freePerDay) * NEURON_USD, 0);
}

export function projectVectorize(queries: number, storedVectors: number, writes = storedVectors) {
	const queriedDimensions = (queries + writes) * VECTOR_DIMENSIONS;
	const storedDimensions = storedVectors * VECTOR_DIMENSIONS;
	return {
		queriedDimensions,
		storedDimensions,
		usd: Math.max(0, queriedDimensions - 50_000_000) * 0.01 / 1e6 +
			Math.max(0, storedDimensions - 10_000_000) * 0.05 / 1e8,
	};
}

export async function readAiUsage(env: Env, now = new Date()) {
	const month = now.toISOString().slice(0, 7);
	const config = resolveAiCostControlConfig(env);
	const { results } = await env.DB.prepare(
		`SELECT feature, model, count(*) as calls,
		  sum(prompt_tokens) as input, sum(completion_tokens) as output
		FROM ai_usage_events WHERE environment=? AND month_key=? AND state IN ('completed','failed')
		AND provider_started_at IS NOT NULL GROUP BY feature, model`,
	).bind(config.environment, month).all<{ feature: string; model: string; calls: number; input: number; output: number }>();
	const byFeature = new Map<string, { feature: string; calls: number; inputTokens: number; outputTokens: number; neurons: number }>();
	for (const r of results) {
		const neurons = neuronCount(r.model, r.input, r.output);
		const f = byFeature.get(r.feature) ?? { feature: r.feature, calls: 0, inputTokens: 0, outputTokens: 0, neurons: 0 };
		f.calls += r.calls;
		f.inputTokens += r.input;
		f.outputTokens += r.output;
		f.neurons += neurons;
		byFeature.set(r.feature, f);
	}
	const { results: vectorRows } = await env.DB.prepare(
		`SELECT feature, SUM(prompt_tokens) as dimensions FROM ai_usage_events WHERE environment=? AND month_key=?
			AND model='vectorize' GROUP BY feature`,
	).bind(config.environment, month).all<{ feature: string; dimensions: number }>();
	const dimensions = (feature: string) => vectorRows.find((r) => r.feature === feature)?.dimensions ?? 0;
	const monthDays = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate();
	const writeDimensions = dimensions("vectorize_upsert");
	const queryDimensions = dimensions("vectorize_query") + writeDimensions;
	const { results: dailySpend } = await env.DB.prepare(
		`SELECT date(created_at / 1000, 'unixepoch') AS day, model, SUM(actual_cost_micros) AS micros
		 FROM ai_usage_events WHERE environment=? AND month_key=? AND state IN ('completed','failed')
		 GROUP BY day, model`,
	).bind(config.environment, month).all<{ day: string; model: string; micros: number }>();
	const byDay = new Map<string, number>();
	let unmeteredMicros = 0;
	for (const { day, model, micros } of dailySpend) {
		if (Object.hasOwn(NEURON_RATES, model)) byDay.set(day, (byDay.get(day) ?? 0) + micros);
		else unmeteredMicros += micros;
	}
	const actualAiMicros = unmeteredMicros + [...byDay.values()]
		.reduce((spent, micros) => spent + Math.max(0, micros - (config.dailyFreeMicros ?? 0)), 0);
	const actualAiUsd = actualAiMicros / 1e6;
	const approved = await env.DB.prepare(
		"SELECT approved_budget_micros FROM ai_usage_months WHERE environment=? AND month_key=?",
	).bind(config.environment, month).first<{ approved_budget_micros: number }>();
	// The index is described for its storage cost only; an index Vectorize cannot describe yet costs nothing to store.
	const index = await env.SEMANTIC_INDEX?.describe().catch(() => undefined) as VectorizeIndexDetails | VectorizeIndexInfo | undefined;
	const storedDimensions = index
		? "vectorCount" in index ? index.vectorCount * index.dimensions : index.vectorsCount * ("dimensions" in index.config ? index.config.dimensions : VECTOR_DIMENSIONS)
		: 0;
	const vectorUsd = (queries: number) => Math.max(0, queries - 50_000_000 / 4) * .01 / 1e6 +
		Math.max(0, storedDimensions - 10_000_000 / 4) * .05 / 1e8;
	const spentUsd = actualAiUsd + vectorUsd(queryDimensions);
	const factor = monthDays / now.getUTCDate();

	return {
		month, budgetUsd: MONTHLY_AI_LIMIT_USD, brandBudgetUsd: MONTHLY_AI_LIMIT_USD / 4, spentUsd,
		projectedUsd: actualAiUsd * factor + vectorUsd(queryDimensions * factor),
		vectorize: { queryDimensions, writeDimensions, storedDimensions },
		paused: actualAiMicros >= Math.max(approved?.approved_budget_micros ?? 0, config.reviewThresholdMicros),
		features: [...byFeature.values()],
	};
}

export async function recordVectorize(env: Env, feature: "vectorize_query" | "vectorize_upsert", count: number, mailboxId: string) {
	const config = resolveAiCostControlConfig(env);
	const date = new Date();
	const month = date.toISOString().slice(0, 7);
	const at = date.getTime();
	await env.DB.batch([
		env.DB.prepare(`INSERT INTO ai_usage_months (environment, month_key, approved_budget_micros, updated_at)
			VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING`).bind(config.environment, month, config.reviewThresholdMicros, at),
		env.DB.prepare(`INSERT INTO ai_usage_events (id, environment, month_key, mailbox_id, feature,
			requested_tier, selected_tier, model, state, prompt_tokens, created_at, completed_at)
			VALUES (?, ?, ?, ?, ?, 'auto', 'cheap', 'vectorize', 'deterministic', ?, ?, ?)`)
			.bind(crypto.randomUUID(), config.environment, month, mailboxId, feature, count * VECTOR_DIMENSIONS, at, at),
	]);
}
