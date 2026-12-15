/**
 * The one direction rule for text of either direction, used by the bidi text component, the composer's paragraphs and
 * the HTML a message is sent with. A paragraph reads in the direction most of its words read; a reply or forward
 * prefix ("Re:", "Fwd:", "رد:") and the runs that always read left to right (addresses, links, phone numbers, figures)
 * do not vote. Inside a paragraph every run of the other direction is isolated, so "Re:" keeps its colon, a phone
 * number keeps its digit groups and an Arabic name keeps its comma in an English line.
 */
export type Direction = "ltr" | "rtl";
export type BidiRun = { text: string; dir?: Direction };
export type BidiParagraph = { dir: Direction | null; runs: BidiRun[] };

const RTL_LETTER = /[\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Syriac}\p{Script=Thaana}]/u;
const PREFIX = /^(?:\s*(?:re|fwd?|fw|aw|رد|إعادة توجيه)\s*:)+[^\S\n]*/iu;
// Addresses, links, phone numbers and figures: they read left to right inside Arabic text (law 10.8).
const LTR_ALWAYS = String.raw`[\w.+-]+@[\w-]+(?:\.[\w-]+)+|(?:https?:\/\/|www\.)[^\s<>"]+[^\s<>".,،؛:!?)]|\+?\d[\d ().-]{5,}\d|\d+(?:[.,:/]\d+)*%?`;
const LTR_IN_RTL = /[\p{Script=Latin}\d+](?:[^\p{Script=Arabic}\p{Script=Hebrew}\n]*[\p{Script=Latin}\p{M}\d%])?/gu;
const RTL_IN_LTR = /[\p{Script=Arabic}\p{Script=Hebrew}](?:[^\p{Script=Latin}\n]*[\p{Script=Arabic}\p{Script=Hebrew}\p{M}])?/gu;

/** The direction most of a paragraph's words read in (a tie goes to the first); null when it has none (a figure, a blank line). */
export function textDirection(text: string): Direction | null {
	const voting = text.replace(PREFIX, "").replace(new RegExp(LTR_ALWAYS, "gu"), " ");
	let rtl = 0;
	let ltr = 0;
	let first: Direction | null = null;
	for (const word of voting.match(/\p{L}[\p{L}\p{M}]*/gu) ?? []) {
		const dir = RTL_LETTER.test(word) ? "rtl" : "ltr";
		first ??= dir;
		if (dir === "rtl") rtl++;
		else ltr++;
	}
	return rtl === ltr ? first : rtl > ltr ? "rtl" : "ltr";
}

/** A subject's reply or forward prefix apart from the rest; the prefix keeps its own order whichever way the rest reads. */
export function splitSubjectPrefix(subject: string): [prefix: string, rest: string] {
	const match = PREFIX.exec(subject);
	return match && match[0].length < subject.length ? [match[0].trim(), subject.slice(match[0].length)] : ["", subject];
}

/** A paragraph's text cut into runs, each run of the other direction marked with its own. */
export function bidiRuns(text: string, dir: Direction | null): BidiRun[] {
	if (!dir) return text ? [{ text }] : [];
	const other = dir === "rtl" ? LTR_IN_RTL : RTL_IN_LTR;
	const out: BidiRun[] = [];
	let cursor = 0;
	for (const match of text.matchAll(other)) {
		if (match.index > cursor) out.push({ text: text.slice(cursor, match.index) });
		out.push({ text: match[0], dir: dir === "rtl" ? "ltr" : "rtl" });
		cursor = match.index + match[0].length;
	}
	if (cursor < text.length) out.push({ text: text.slice(cursor) });
	return out;
}

/**
 * One line of text laid out: its direction and its runs, the prefix and every other-direction run isolated. A line
 * with figures and no words (a phone number) reads left to right, so its digit groups keep their order.
 */
export function bidiLine(line: string, fallback: Direction | null = /\p{N}/u.test(line) ? "ltr" : null): BidiParagraph {
	const dir = textDirection(line);
	if (!dir) return { dir: fallback, runs: bidiRuns(line, fallback) };
	const [prefix, rest] = splitSubjectPrefix(line);
	if (!prefix) return { dir, runs: bidiRuns(line, dir) };
	const prefixDir: Direction = RTL_LETTER.test(prefix) ? "rtl" : "ltr";
	const space = line.slice(line.indexOf(prefix) + prefix.length, line.length - rest.length);
	return { dir, runs: [{ text: prefix, dir: prefixDir }, ...(space ? [{ text: space }] : []), ...bidiRuns(rest, dir)] };
}

/**
 * Text of several paragraphs: each line takes its own direction, and a line with no words (blank, or only a phone
 * number) keeps the direction above it (lines before the first words, the direction of the first words), with its
 * figures isolated left to right inside an Arabic paragraph.
 */
export function bidiParagraphs(text: string): BidiParagraph[] {
	const lines = text.replace(/\r\n?/g, "\n").split("\n");
	const own = lines.map(textDirection);
	let above = own.find(Boolean) ?? null;
	return lines.map((line, index) => {
		above = own[index] ?? above;
		return bidiLine(line, above ?? (/\p{N}/u.test(line) ? "ltr" : null));
	});
}

/** Wraps each run of the other direction in Unicode isolates, for text that cannot carry markup (a title, a toast). */
export function isolatedText(text: string): string {
	return bidiParagraphs(text).map(({ runs: parts }) => parts.map(({ text: part, dir }) =>
		dir === "ltr" ? `⁦${part}⁩` : dir === "rtl" ? `⁧${part}⁩` : part).join("")).join("\n");
}
