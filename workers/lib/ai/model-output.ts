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
	messages: ModelMessage[]; max_tokens: number; temperature: number;
}, onText?: (text: string) => void): Promise<unknown> {
	const options = model === GPT_OSS ? { reasoning_effort: "low" }
		: model === QWEN ? { chat_template_kwargs: { enable_thinking: false } } : {};
	if (!onText) return ai.run(model as keyof AiModels, { ...inputs, ...options });
	const stream = await ai.run(model as keyof AiModels, { ...inputs, ...options, stream: true }) as ReadableStream<Uint8Array>;
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let response = "";
	let usage: ModelResult["usage"];
	let pending = "";
	for (let part = await reader.read(); !part.done; part = await reader.read()) {
		const lines = (pending + decoder.decode(part.value, { stream: true })).split("\n");
		pending = lines.pop() ?? "";
		for (const line of lines) {
			if (!line.startsWith("data:") || line.includes("[DONE]")) continue;
			const event = JSON.parse(line.slice(5)) as ModelResult & { choices?: Array<{ delta?: { content?: string } }> };
			usage = event.usage ?? usage;
			const piece = typeof event.response === "string" ? event.response : event.choices?.[0]?.delta?.content ?? "";
			if (!piece) continue;
			response += piece;
			onText(response);
		}
	}
	return { response, usage };
}
