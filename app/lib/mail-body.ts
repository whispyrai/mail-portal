// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import { escapeHtml } from "./html-text.ts";
import { bidiLine } from "../../shared/bidi.ts";

/** A body with no markup at all is a plain-text message: its line breaks are its layout. */
export function isPlainTextBody(body: string): boolean {
	return !/<(?:html|body|head|div|p|br|span|table|a|b|i|u|font|img|ul|ol|li|blockquote|h[1-6]|center|pre|style)\b[^>]*>/i.test(body);
}

// Links people write out in plain text: full URLs, bare www. hosts, and addresses.
const LINK = /\b(?:https?:\/\/|www\.)[^\s<>"']+|[\w.+-]+@[\w-]+(?:\.[\w-]+)+/gi;
// Punctuation that closes the sentence, not the link ("see https://x.com/a.").
const TRAILING = /[).,;:!?\]'"»”’]/;
const count = (text: string, char: string) => text.split(char).length - 1;

export type TextPiece = { text: string; href?: string };

/** Splits free text into plain runs and links, each link with the address it opens. */
export function linkPieces(text: string): TextPiece[] {
	const pieces: TextPiece[] = [];
	let last = 0;
	for (const match of text.matchAll(LINK)) {
		let link = match[0];
		// A closing bracket stays when the link opened one: wiki/A_(b) keeps its ")".
		while (TRAILING.test(link.slice(-1)) && !(link.endsWith(")") && count(link, "(") >= count(link, ")"))) link = link.slice(0, -1);
		const start = match.index!;
		if (start > last) pieces.push({ text: text.slice(last, start) });
		const href = link.includes("@") && !/^(?:https?:\/\/|www\.)/i.test(link)
			? `mailto:${link}`
			: /^www\./i.test(link) ? `https://${link}` : link;
		pieces.push({ text: link, href });
		last = start + link.length;
	}
	if (last < text.length) pieces.push({ text: text.slice(last) });
	return pieces;
}

// An Arabic or Hebrew run, with the punctuation and digits inside it.
// A clause takes the sentence mark that closes it, so "…الموسيقى." keeps its full stop at its own end, on the left.
const RTL_RUN = /[\u0590-\u08FF](?:[\u0590-\u08FF\d\s.,:;!?()'"-]*[\u0590-\u08FF])?[.!?:;,\u2026]*/g;
const isClause = (run: string) => run.trim().split(/\s+/).length >= 3;
/** The line reads left to right: its first letter is not Arabic or Hebrew. */
export const startsLtr = (line: string) => !/^[^A-Za-z\u00C0-\u024F\u0590-\u08FF]*[\u0590-\u08FF]/.test(line);
/** The first Arabic or Hebrew clause of three words or more in an English line, which line breaks and cuts tear apart. */
export function rtlClause(line: string): { start: number; end: number } | null {
	if (!startsLtr(line)) return null;
	const match = [...line.matchAll(RTL_RUN)].find((run) => isClause(run[0]));
	return match ? { start: match.index!, end: match.index! + match[0].length } : null;
}
/** The one direction rule (shared/bidi.ts): most of the line's words, "Re:" and figures not voting. */
const dirOf = (line: string) => bidiLine(line).dir ?? "auto";
const lineHtml = (line: string) => linkPieces(line)
	.map((piece) => (piece.href ? `<a href="${escapeHtml(piece.href)}">${escapeHtml(piece.text)}</a>` : escapeHtml(piece.text)))
	.join("");

/**
 * A plain-text message as HTML: every line its own block with its own direction, so an Arabic line, an English
 * signature and a quoted line each read the right way, blank lines kept, and links live. An Arabic sentence written
 * inside an English line is its own right-to-left line between the English around it, at every width.
 */
export function plainTextToHtml(text: string): string {
	return text
		.replace(/\r\n?/g, "\n")
		.split("\n")
		.map((line) => {
			if (!line.trim()) return "<div><br></div>";
			const blocks: string[] = [];
			let rest = line;
			for (let clause = rtlClause(rest); clause; clause = rtlClause(rest)) {
				const before = rest.slice(0, clause.start).trim();
				if (before) blocks.push(`<div dir="${dirOf(before)}">${lineHtml(before)}</div>`);
				blocks.push(`<div dir="rtl">${lineHtml(rest.slice(clause.start, clause.end))}</div>`);
				rest = rest.slice(clause.end).trim();
			}
			if (rest) blocks.push(`<div dir="${dirOf(rest)}">${lineHtml(rest)}</div>`);
			return blocks.join("");
		})
		.join("");
}

const VIEWPORT_HEIGHT = /(?:min-|max-)?(?:height|block-size)\s*:[^;}]*\d(?:\.\d+)?[dsl]?v(?:h|b|min|max)\b[^;}]*;?/gi;

/**
 * A frame sized to its content has the content as its viewport, so a "100vh" height is circular: the frame can never
 * shrink below it and a two-line message sits in a screen-tall box. Heights in viewport units are dropped.
 */
export function withoutViewportHeights(css: string): string {
	return css.replace(VIEWPORT_HEIGHT, "");
}
