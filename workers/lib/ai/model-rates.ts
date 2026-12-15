export const SCOUT = "@cf/meta/llama-4-scout-17b-16e-instruct";
export const LLAMA = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
export const MARKDOWN = "tomarkdown";
export const BGE = "@cf/baai/bge-m3";
export const GPT_OSS = "@cf/openai/gpt-oss-120b";
export const QWEN = "@cf/qwen/qwen3.8-27b";
export const DRAFT_CANDIDATES = [GPT_OSS, QWEN] as const;
export const MICROS_PER_NEURON = 11;
// https://developers.cloudflare.com/workers-ai/platform/pricing/
// Charge cached input at the full input rate for the budget and the projection.
export const NEURON_RATES: Readonly<Record<string, readonly [number, number]>> = {
	[SCOUT]: [24545, 77273], [LLAMA]: [26668, 204805], [BGE]: [1075, 0],
	[GPT_OSS]: [31818, 68182], [QWEN]: [40909, 290909],
};
export const neuronCount = (model: string, input: number, output: number) => {
	const [a, b] = NEURON_RATES[model] ?? [0, 0];
	return (a * input + b * output) / 1e6;
};
export const neuronMicros = (neurons: number) => Math.ceil(neurons * MICROS_PER_NEURON);
