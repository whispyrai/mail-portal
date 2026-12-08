export const SCOUT = "@cf/meta/llama-4-scout-17b-16e-instruct";
export const LLAMA = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
export const MARKDOWN = "tomarkdown";
export const BGE = "@cf/baai/bge-m3";
export const MICROS_PER_NEURON = 11;
export const NEURON_RATES: Readonly<Record<string, readonly [number, number]>> = {
	[SCOUT]: [24545, 77273], [LLAMA]: [26668, 204805], [BGE]: [1075, 0],
};
export const neuronCount = (model: string, input: number, output: number) => {
	const [a, b] = NEURON_RATES[model] ?? [0, 0];
	return (a * input + b * output) / 1e6;
};
export const neuronMicros = (neurons: number) => Math.ceil(neurons * MICROS_PER_NEURON);
