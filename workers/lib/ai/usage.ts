import type { Env } from "../../types.ts";
import { resolveAiCostControlConfig } from "../ai-cost-control.ts";
import { createAiCostController, getCachedAiResponse, putCachedAiResponse } from "../ai-cost-control-d1.ts";
import { readChatStream, readModelUsage, runChatModel, type ModelMessage } from "./model-output.ts";
import { LLAMA, MARKDOWN, SCOUT, NEURON_RATES, neuronCount, neuronMicros } from "./model-rates.ts";
export { aiDeadline, AiTimedOut } from "./deadline.ts";
import { acquireAiLease } from "./lease.ts";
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
	cachedOnly?: boolean;
	fresh?: boolean;
	onStart?: () => Promise<void>;
	checkCurrent?: () => Promise<void>;
	signal?: AbortSignal;
	run(): Promise<unknown>;
	decode(raw: unknown): T;
};
export async function costedCached<T>(env: Env, input: RunParams<T> & { cachedOnly: true }): Promise<T | null>;
export async function costedCached<T>(env: Env, input: RunParams<T>): Promise<T>;
export async function costedCached<T>(env: Env, input: RunParams<T>): Promise<T | null> {
	const base = resolveAiCostControlConfig(env);
	const tier = input.model === LLAMA || (input.feature === "writing_draft" && input.model !== SCOUT) ? "strong" : "cheap";
	const config = { ...base, [tier === "strong" ? "strongModel" : "cheapModel"]: input.model };
	const cacheScope = JSON.stringify([input.mailboxId, input.actorUserId]);
	const keyBytes = new TextEncoder().encode(JSON.stringify([base.environment, cacheScope, input.feature, input.model, input.key]));
	const cacheKey = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", keyBytes)), (byte) => byte.toString(16).padStart(2, "0")).join("");
	const controller = createAiCostController(env, config);
	const estimated = Math.max(1, neuronMicros(neuronCount(input.model, input.inputTokens, input.maxOutputTokens)));
	const estimatedMicros = input.model === MARKDOWN ? 1 : estimated;
	const usage = {
		...input, requestedTier: tier, escalationReason: tier === "strong" ? "Selected for personal draft quality" : undefined,
		cacheKey, estimatedCostMicros: estimatedMicros,
	} as const;
	const requestAt = Date.now();
	const lookup = (newerThan?: number) => getCachedAiResponse<T>(env, { cacheKey, cacheScope, newerThan });
	const useCached = async (value: T) => {
		await controller.beginUsage({ ...usage, cacheHit: true });
		return value;
	};
	const cached = input.fresh ? null : await lookup();
	if (cached !== null) return useCached(cached);
	if (input.cachedOnly) return null;
	const lease = await acquireAiLease(env.DB, cacheKey, input.signal);
	const work = async () => {
		const decision = await controller.beginUsage({ ...usage, cacheHit: false });
		if (decision.decision === "block") {
			if (!decision.reviewRequired && decision.reason !== "strong_tier_paused_at_alert_threshold") {
				throw new Error("AI is temporarily unavailable");
			}
			await alertBudget(env, base.environment, new Date().toISOString().slice(0, 7));
			throw new AiPaused();
		}
		const id = decision.reservationId!;
		try {
			await input.onStart?.();
			input.signal?.throwIfAborted();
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
			if (input.signal?.aborted) return value;
			await input.checkCurrent?.();
			await lease.verify();
			const now = Date.now();
			const stored = await putCachedAiResponse(env, { ...input, cacheKey, cacheScope, value, now })
				.then(() => true, () => false);
			try {
				await input.checkCurrent?.();
			} catch (error) {
				if (stored) {
					await env.DB.prepare("DELETE FROM ai_response_cache WHERE cache_key = ? AND environment = ? AND mailbox_scope = ? AND created_at = ?")
						.bind(cacheKey, base.environment, cacheScope.toLowerCase(), now).run().catch(() => undefined);
				}
				throw error;
			}
			return value;
		} catch (error) {
			await controller.failUsage(id, { errorCode: "provider_or_cache_failed" });
			throw error;
		}
	};
	try {
		input.signal?.throwIfAborted();
		const filled = await lookup(input.fresh ? requestAt : undefined);
		if (filled !== null) return useCached(filled);
		return await work();
	} finally {
		await lease.release().catch(() => undefined);
	}
}

export function runTextModel<T>(
	env: Env, identity: AiIdentity,
	input: {
		model?: string; messages: ModelMessage[]; maxTokens: number; temperature?: number; jsonObject?: boolean; decode(raw: unknown): T;
		progress?: (text: string) => Promise<void>; signal?: AbortSignal; holdForUsage?: boolean; cachedOnly?: boolean; fresh?: boolean; onStart?: () => Promise<void>; checkCurrent?: () => Promise<void>;
	},
) {
	const model = input.model ?? SCOUT;
	return costedCached(env, {
		...identity, model, key: [input.messages, input.jsonObject, input.maxTokens, input.temperature], inputTokens: new TextEncoder().encode(JSON.stringify(input.messages)).length,
		maxOutputTokens: input.maxTokens, decode: input.decode,
		cachedOnly: input.cachedOnly, fresh: input.fresh, signal: input.signal, onStart: input.onStart, checkCurrent: input.checkCurrent,
		run: async () => {
			input.signal?.throwIfAborted();
			const raw = await runChatModel(env.AI, model, {
				messages: input.messages, max_tokens: input.maxTokens, temperature: input.temperature ?? 0,
				...(input.jsonObject ? { response_format: { type: "json_object" as const } } : {}),
				...(input.progress ? { stream: true } : {}),
			});
			if (!input.progress) return raw;
			return readChatStream(raw, input.holdForUsage ? undefined : input.signal, async (text) => {
				if (!input.signal?.aborted) await input.progress?.(text);
			});
		},
	});
}

async function alertBudget(env: Env, environment: string, month: string) {
	await raiseAlert(env, "ai_budget", `${environment}:${month}`, `AI spend for ${month} reached its alert or review threshold.`)
		.catch((error) => console.error("Could not record AI budget alert", error));
}
