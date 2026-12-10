const LRI = "⁦";
const PDI = "⁩";
// Addresses, links, phone numbers and figures: runs that must read left to right inside Arabic text (law 10.8).
const LTR_RUN = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+|https?:\/\/\S+|\+?\d[\d\s().-]{5,}\d|\d+(?:[.,:/]\d+)*%?/g;

/** Wraps each left-to-right run of a piece of free text in a bidi isolate, so it keeps its order in Arabic. */
export function isolateLtrRuns(text: string): string {
	return text.replace(LTR_RUN, (run) => `${LRI}${run}${PDI}`);
}

/**
 * A subject's reply or forward prefix ("Re:", "Fwd:") apart from the rest, so the prefix is isolated and keeps its
 * order while the rest sets the direction: an Arabic subject reads right to left with "Re:" whole at its start.
 */
export function splitSubjectPrefix(subject: string): [prefix: string, rest: string] {
	const match = /^(?:\s*(?:re|fwd?|aw|رد)\s*:)+\s*/iu.exec(subject);
	return match && match[0].length < subject.length ? [match[0].trim(), subject.slice(match[0].length)] : ["", subject];
}
