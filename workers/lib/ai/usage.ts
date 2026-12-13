import type { Env } from "../../types.ts";
import { buildAiCacheKey, resolveAiCostControlConfig } from "../ai-cost-control.ts";
import { createAiCostController, getCachedAiResponse, putCachedAiResponse } from "../ai-cost-control-d1.ts";
import { readChatStream, readModelUsage, runChatModel, type ModelMessage } from "./model-output.ts";
import { LLAMA, MARKDOWN, SCOUT, NEURON_RATES, neuronCount, neuronMicros } from "./model-rates.ts";
import { raiseAlert } from "../admin-alerts.ts";

export { SCOUT, LLAMA, MARKDOWN, BGE, neuronCount } from "./model-rates.ts";
export { modelJson, modelText } from "./model-output.ts";
export const AI_PAUSE_MESSAGE = "AI is paused for this month's budget.";
export class AiPaused extends Error {
	constructor() { super(AI_PAUSE_MESSAGE); }
}

export type AiIdentity = { feature: string; mailboxId?: string; actorUserId?: string };
type RunParams<T> = AiIdentity & {
	model: string;
	key: unknown;
	inputTokens: number;
	maxOutputTokens: number;
	independent?: boolean;
	run(): Promise<unknown>;
	decode(raw: unknown): T;
};
const inflight = new WeakMap<D1Database, Map<string, Promise<unknown>>>();
export async function costedCached<T>(env: Env, input: RunParams<T>): Promise<T> {
	const base = resolveAiCostControlConfig(env);
	const tier = input.model === LLAMA || (input.feature === "writing_draft" && input.model !== SCOUT) ? "strong" : "cheap";
	const config = { ...base, [tier === "strong" ? "strongModel" : "cheapModel"]: input.model };
	const cacheScope = JSON.stringify([input.mailboxId, input.actorUserId]);
	const cacheKey = await buildAiCacheKey({
		...input, tier, promptVersion: "a1-v1", sourceVersion: "1",
		input: [base.environment, cacheScope, input.key],
	});
	let pending = inflight.get(env.DB);
	if (!pending) {
		pending = new Map();
		inflight.set(env.DB, pending);
	}
	const existing = pending.get(cacheKey);
	if (existing && !input.independent) return existing as Promise<T>;

	const work = async () => {
		const controller = createAiCostController(env, config);
		const cached = await getCachedAiResponse<T>(env, { cacheKey, cacheScope });
		const estimated = Math.max(1, neuronMicros(neuronCount(input.model, input.inputTokens, input.maxOutputTokens)));
		const estimatedMicros = input.model === MARKDOWN ? 1 : estimated;
		const decision = await controller.beginUsage({
			...input, requestedTier: tier, escalationReason: tier === "strong" ? "Selected for personal draft quality" : undefined,
			cacheKey, estimatedCostMicros: estimatedMicros, cacheHit: cached !== null,
		});
		if (cached !== null) return cached;
		if (decision.decision === "block") {
			if (!decision.reviewRequired && decision.reason !== "strong_tier_paused_at_alert_threshold") {
				throw new Error("AI is temporarily unavailable");
			}
			await alertBudget(env, base.environment, new Date().toISOString().slice(0, 7));
			throw new AiPaused();
		}
		const id = decision.reservationId!;
		try {
			if (!await controller.startUsage(id)) throw new Error("AI reservation expired");
			const raw = await input.run();
			const { promptTokens, completionTokens } = readModelUsage(raw, input.inputTokens);
			const actualCostMicros = NEURON_RATES[input.model]
				? neuronMicros(neuronCount(input.model, promptTokens, completionTokens))
				: input.model === MARKDOWN ? 0 : estimatedMicros;
			const result = await controller.completeUsage(id, { actualCostMicros, promptTokens, completionTokens });
			if (!result.completed) throw new Error("AI usage could not be recorded");
			if (result.emitAlert) await alertBudget(env, base.environment, result.month.monthKey);
			const value = input.decode(raw);
			await putCachedAiResponse(env, { ...input, cacheKey, cacheScope, value, ttlMs: 365 * 24 * 60 * 60_000 });
			return value;
		} catch (error) {
			await controller.failUsage(id, { errorCode: "provider_or_cache_failed" });
			throw error;
		}
	};
	if (input.independent) return work();
	const joined = work();
	pending.set(cacheKey, joined);
	try { return await joined; }
	finally { pending.delete(cacheKey); }
}

async function selectedKey(identity: AiIdentity, key: unknown) {
	const cacheScope = JSON.stringify([identity.mailboxId, identity.actorUserId]);
	const cacheKey = await buildAiCacheKey({
		...identity, model: "selected", tier: "cheap", promptVersion: "selected-v1", sourceVersion: "1",
		input: [cacheScope, key],
	});
	return { cacheKey, cacheScope };
}

export async function readSelectedResponse<T>(env: Env, identity: AiIdentity, key: unknown) {
	return getCachedAiResponse<T>(env, await selectedKey(identity, key));
}

export async function cacheSelectedResponse<T>(
	env: Env, identity: AiIdentity, key: unknown, select: () => Promise<T>, ttl?: (value: T) => number | undefined, fresh = false,
) {
	const where = await selectedKey(identity, key);
	const cached = fresh ? null : await getCachedAiResponse<T>(env, where);
	if (cached !== null) return cached;
	const value = await select();
	await putCachedAiResponse(env, { ...identity, ...where, value, ttlMs: ttl?.(value) });
	return value;
}

export class AiTimedOut extends Error {
	constructor() { super("AI took too long"); }
}

export async function aiDeadline<T>(work: Promise<T>, ms: number, signal?: AbortSignal): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	let abort: (() => void) | undefined;
	try {
		return await Promise.race([work, new Promise<never>((_, reject) => {
			timer = setTimeout(() => reject(new AiTimedOut()), ms);
			abort = () => reject(signal?.reason);
			if (signal?.aborted) abort();
			else signal?.addEventListener("abort", abort, { once: true });
		})]);
	} finally {
		clearTimeout(timer);
		if (abort) signal?.removeEventListener("abort", abort);
	}
}

export function runTextModel<T>(
	env: Env, identity: AiIdentity,
	input: {
		model?: string; messages: ModelMessage[]; cacheVersion?: unknown; maxTokens: number; temperature?: number; jsonObject?: boolean; decode(raw: unknown): T;
		progress?: (text: string) => Promise<void>; signal?: AbortSignal;
	},
) {
	const model = input.model ?? SCOUT;
	return costedCached(env, {
		...identity, model, key: input.cacheVersion ?? (input.jsonObject ? ["json-object", input.messages] : input.messages), inputTokens: new TextEncoder().encode(JSON.stringify(input.messages)).length,
		maxOutputTokens: input.maxTokens, decode: input.decode,
		independent: Boolean(input.signal),
		run: async () => {
			input.signal?.throwIfAborted();
			const raw = await runChatModel(env.AI, model, {
				messages: input.messages, max_tokens: input.maxTokens, temperature: input.temperature ?? 0,
				...(input.jsonObject ? { response_format: { type: "json_object" as const } } : {}),
				...(input.progress ? { stream: true } : {}),
			});
			return input.progress ? readChatStream(raw, input.signal, input.progress) : raw;
		},
	});
}

async function alertBudget(env: Env, environment: string, month: string) {
	await raiseAlert(env, "ai_budget", `${environment}:${month}`, `AI spend for ${month} reached its alert or review threshold.`)
		.catch((error) => console.error("Could not record AI budget alert", error));
}
