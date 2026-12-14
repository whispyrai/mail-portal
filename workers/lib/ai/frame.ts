import type { Env } from "../../types.ts";
import { GPT_OSS, QWEN } from "./model-rates.ts";
import { modelJson } from "./model-output.ts";
import { z } from "zod";
import { aiDeadline, AiPaused, runTextModel, type AiIdentity } from "./usage.ts";

const cachedFrame = z.object({ generatedAt: z.string().datetime(), data: z.unknown() });

export async function runAiFrame<T>(env: Env, identity: AiIdentity, input: {
	prompt: string;
	pack: unknown;
	model?: string;
	maxTokens?: number;
	signal?: AbortSignal;
	cachedOnly?: boolean;
	fresh?: boolean;
	timeout?: number;
	onStart?: () => Promise<void>;
	checkCurrent?: () => Promise<void>;
	onResult?: (generatedAt: string, cached: boolean) => void;
	canRetry?: (error: unknown) => boolean;
	progress?: (json: string) => Promise<void>;
	defer?: (work: Promise<unknown>) => void;
	decode(value: unknown): T;
}): Promise<T | null> {
	const primary = input.model ?? QWEN;
	const deadline = Date.now() + (input.timeout ?? 9_000);
	const messages = [
		{ role: "system" as const, content: input.prompt },
		{ role: "user" as const, content: JSON.stringify(input.pack) },
	];
	const launch = (model: string, cachedOnly: boolean, timeout: number) => {
		const timer = new AbortController();
		// A late answer is kept for the next ask, but dated when it was asked for, so the retry the user saw stays newest.
		const generatedAt = new Date().toISOString();
		const signal = input.signal ? AbortSignal.any([input.signal, timer.signal]) : timer.signal;
		const work = runTextModel(env, identity, {
			model, messages, jsonObject: true, maxTokens: input.maxTokens ?? 700,
			progress: input.progress, signal, holdForUsage: Boolean(input.defer), cachedOnly, fresh: input.fresh, onStart: input.onStart, checkCurrent: input.checkCurrent,
			decode: (raw) => {
				const value = modelJson(raw);
				input.decode(value);
				return { generatedAt, data: value };
			},
		});
		if (!cachedOnly) input.defer?.(work);
		return aiDeadline(work, timeout, input.signal).finally(() => timer.abort());
	};
	const models = [primary, primary === GPT_OSS ? QWEN : GPT_OSS];
	let failure: unknown;
	const unpack = (value: unknown, cached: boolean) => {
		const entry = cachedFrame.parse(value);
		const decoded = input.decode(entry.data);
		input.onResult?.(entry.generatedAt, cached);
		return decoded;
	};
	if (!input.fresh) {
		const candidates = await Promise.all(models.map(async (model) => {
			try {
				const result = await launch(model, true, Math.max(1, deadline - Date.now()));
				return result === null ? null : cachedFrame.parse(result);
			} catch (error) {
				if (error instanceof AiPaused || input.signal?.aborted || input.canRetry?.(error) === false) throw error;
				failure = error;
				return null;
			}
		}));
		for (const cached of candidates.filter((candidate) => candidate !== null)
			.sort((a, b) => b.generatedAt.localeCompare(a.generatedAt))) {
			try { return unpack(cached, true); }
			catch (error) { failure = error; }
		}
	}
	if (input.cachedOnly) return null;
	for (const [index, model] of models.entries()) {
		input.signal?.throwIfAborted();
		try {
			const remaining = Math.max(1, deadline - Date.now());
			return unpack(await launch(model, false, index ? remaining : Math.ceil(remaining * 0.62)), false);
		} catch (error) {
			if (error instanceof AiPaused || input.signal?.aborted || input.canRetry?.(error) === false) throw error;
			failure = error;
		}
	}
	throw failure;
}

/** Consume complete entries in the first JSON array while the model is writing it. */
export function streamedEntries(json: string, key: string): unknown[] {
	const start = new RegExp(`^\\s*\\{\\s*"${key}"\\s*:\\s*\\[`, "u").exec(json)?.[0].length;
	if (start === undefined) return [];
	const entries: unknown[] = [];
	let depth = 0, quoted = false, escaped = false, from = start;
	for (let i = start; i < json.length; i++) {
		const char = json[i]!;
		if (quoted) {
			if (escaped) escaped = false;
			else if (char === "\\") escaped = true;
			else if (char === '"') quoted = false;
		} else if (char === '"') quoted = true;
		else if (char === "{" || char === "[") depth++;
		else if (char === "]" && depth === 0) break;
		else if (char === "]" || char === "}") {
			depth--;
			if (depth === 0 && char === "}") {
				try { entries.push(JSON.parse(json.slice(from, i + 1).replace(/^\s*,/u, ""))); }
				catch { break; }
				from = i + 1;
			}
		}
	}
	return entries;
}
