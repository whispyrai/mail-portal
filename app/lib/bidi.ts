const LRI = "⁦";
const PDI = "⁩";
// Addresses, links, phone numbers and figures: runs that must read left to right inside Arabic text (law 10.8).
const LTR_RUN = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+|https?:\/\/\S+|\+?\d[\d\s().-]{5,}\d|\d+(?:[.,:/]\d+)*%?/g;

/** Wraps each left-to-right run of a piece of free text in a bidi isolate, so it keeps its order in Arabic. */
export function isolateLtrRuns(text: string): string {
	return text.replace(LTR_RUN, (run) => `${LRI}${run}${PDI}`);
}
