import { GPT_OSS, QWEN } from "./model-rates.ts";

type ModelResult = {
	response?: unknown;
	choices?: Array<{ message?: { content?: unknown } }>;
	usage?: { prompt_tokens?: number; completion_tokens?: number };
	meta?: { cost_metric_name_1?: string; cost_metric_value_1?: number };
	tokens?: number;
};

function modelContent(raw: unknown) {
	const result = raw as ModelResult | null | undefined;
	return result?.response ?? result?.choices?.[0]?.message?.content;
}

export function modelText(raw: unknown) {
	const value = modelContent(raw);
	if (typeof value !== "string" || !value.trim()) throw new Error("Empty AI text response");
	return value.trim();
}

export function parseModelJson(value: unknown): unknown {
	if (typeof value !== "string") return value;
	const text = value.trim();
	// Prefer a single explicitly delimited JSON block over braces in surrounding prose.
	const blocks = [...text.matchAll(/^```(?:json)?[ \t]*\r?\n([\s\S]*?)^\s*```[ \t]*\r?$/gim)];
	return JSON.parse(blocks.length === 1 ? blocks[0]![1]! : text);
}

export function modelJson(raw: unknown) {
	return parseModelJson(modelContent(raw));
}

export function modelCitationList(value: unknown): unknown {
	return typeof value === "string" ? value.split(",").map((id) => id.trim()) : value;
}

export function readModelUsage(raw: unknown, fallbackInput = 0) {
	const result = raw as ModelResult | null | undefined;
	const input = result?.usage?.prompt_tokens ??
		(result?.meta?.cost_metric_name_1 === "input_tokens" ? result.meta.cost_metric_value_1 : undefined) ??
		(result?.tokens === undefined ? fallbackInput : 0);
	const output = result?.usage?.completion_tokens ?? result?.tokens ?? 0;
	return { promptTokens: Math.max(0, Math.floor(input)), completionTokens: Math.max(0, Math.floor(output)) };
}

export function readStructuredModelResult(raw: unknown) {
	const value = modelContent(raw);
	// Leave validation to the feature parser so rejected output still settles provider usage.
	return { text: typeof value === "string" ? value : JSON.stringify(value) ?? "", ...readModelUsage(raw) };
}

export type ModelMessage = { role: "user" | "system"; content: string };

export async function runChatModel(ai: Ai, model: string, inputs: {
	messages: ModelMessage[]; max_tokens: number; temperature: number; response_format?: { type: "json_object" }; stream?: boolean;
}): Promise<unknown> {
	const options = model === GPT_OSS ? { reasoning_effort: "low" }
		: model === QWEN ? { chat_template_kwargs: { enable_thinking: false } } : {};
	return ai.run(model as keyof AiModels, { ...inputs, ...options });
}

export async function readChatStream(
	raw: unknown, signal: AbortSignal | undefined, onText: (text: string) => Promise<void>,
) {
	if (!(raw instanceof ReadableStream)) throw new Error("Workers AI returned no text stream");
	const reader = raw.pipeThrough(new TextDecoderStream()).getReader();
	const cancel = () => { void reader.cancel().catch(() => undefined); };
	signal?.addEventListener("abort", cancel, { once: true });
	let response = "";
	let usage: ModelResult["usage"];
	let finish: string | undefined;
	let ended = false;
	let pending = "";
	try {
		while (true) {
			signal?.throwIfAborted();
			const part = await reader.read();
			signal?.throwIfAborted();
			pending += part.value ?? "";
			const lines = pending.split("\n");
			pending = lines.pop()!;
			if (part.done && pending) lines.push(pending);
			let delta = "";
			for (const line of lines) {
				if (!line.startsWith("data:")) continue;
				const data = line.slice(5).trim();
				if (data === "[DONE]") { ended = true; continue; }
				if (!data) continue;
				const event = JSON.parse(data);
				if (event.error || event.errors?.length) throw new Error("Workers AI stream failed");
				usage = event.usage ?? usage;
				finish = event.choices?.[0]?.finish_reason ?? event.finish_reason ?? finish;
				delta += event.choices?.[0]?.delta?.content ?? event.response ?? "";
			}
			if (delta) {
				response += delta;
				await onText(response);
			}
			if (part.done || ended) break;
		}
		if (!ended && !finish) throw new Error("Workers AI stream ended early");
		return { response, usage, choices: [{ finish_reason: finish }] };
	} finally {
		signal?.removeEventListener("abort", cancel);
		cancel();
		reader.releaseLock();
	}
}
