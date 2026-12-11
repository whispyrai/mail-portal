// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import { decodeHtmlEntities } from "./html-entities.ts";

/**
 * The one reader of a mail body as text, for both runtimes: list snippets, search excerpts, collapsed messages,
 * push bodies and the plain-text part of what we send. Bodies arrive as full HTML documents, as fragments, and as
 * slices cut at an arbitrary offset, so every rule below also holds for a tag or a block cut in half.
 * The output is display text, never markup: it is not a sanitizer.
 */

// Elements whose content is markup or metadata, never prose. The `$` arm drops a block a slice cut off.
const HIDDEN_BLOCKS = /<(head|style|script|title|xml|template|noscript|svg|object)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi;
// A slice that starts inside one of those blocks: everything up to its close tag, when no open tag precedes it.
// Found with two plain searches: a lookahead at every character costs Safari half a second on a long thread.
const BLOCK_CLOSE = /<\/(?:head|style|script|title|xml)\s*>/i;
const BLOCK_OPEN = /<(?:head|style|script|title|xml)\b/i;
function withoutCutBlockTail(text: string): string {
	const close = BLOCK_CLOSE.exec(text);
	return !close || BLOCK_OPEN.test(text.slice(0, close.index)) ? text : ` ${text.slice(close.index + close[0].length)}`;
}
// A slice that starts inside a tag: attribute text up to the first ">".
const CUT_TAG_TAIL = /^[^<>]*?(?:=\s*["'][^"'<>]*["']?|\/)\s*>/;
const COMMENT = /<!--[\s\S]*?(?:-->|$)|<!\[(?:if|endif)[^\]]*\]>/gi;
const LINE_BREAK = /<br\b[^>]*>/gi;
const BLOCK = /<\/?(?:p|div|tr|li|ul|ol|h[1-6]|table|tbody|thead|blockquote|section|article|header|footer|hr|pre|center|dl|dt|dd)\b[^>]*>/gi;
const CELL = /<\/?(?:td|th)\b[^>]*>/gi;
// Any other tag, including one cut off at the end of a slice.
const TAG = /<\/?[a-zA-Z!?][^>]*(?:>|$)/g;
// Characters that draw nothing: senders pad preheaders with them, and a list row would show a gap or a box.
const INVISIBLE = /[­͏؜ᅟᅠ឴឵᠎​-‍⁠-⁤⁪-⁯ㅤ﻿ﾠ]/g;
// What is left of a stylesheet that reached the text anyway ("#outlook a{padding:0;}", "{font-family: Tahoma; margin: 0}").
const CSS_RULES = /(?:^|\s)[^\s{}]*\{[^{}]*:[^{}]*\}/g;
const CSS_TAIL = /\{[^{}]*:[^{}]*$/;

function markupToLines(html: string): string {
	let text = html.replace(COMMENT, " ").replace(HIDDEN_BLOCKS, " ");
	text = withoutCutBlockTail(text).replace(CUT_TAG_TAIL, " ");
	text = text.replace(LINE_BREAK, "\n").replace(BLOCK, "\n").replace(CELL, " ").replace(TAG, "");
	return decodeHtmlEntities(text).replace(INVISIBLE, "").replace(/\r\n?/g, "\n").replace(CSS_RULES, " ").replace(CSS_TAIL, "");
}

/** The readable text of a body, one line per line or block, with at most one blank line between paragraphs. */
export function htmlToText(html: string | null | undefined): string {
	if (!html) return "";
	return markupToLines(html)
		.split("\n")
		.map((line) => line.replace(/[^\S\n]+/g, " ").trim())
		.join("\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

/** One line of a body for a row or a preview, cut at a whole character with an ellipsis. */
export function htmlToSnippet(html: string | null | undefined, maxLength = 160): string {
	if (!html) return "";
	const line = markupToLines(html).replace(/\s+/g, " ").trim().normalize("NFC");
	// A character is at most two code units, so the cut never needs more of a long body than twice the length.
	const characters = Array.from(line.slice(0, maxLength * 2));
	if (line.length <= maxLength * 2 && characters.length <= maxLength) return line;
	return `${characters.slice(0, maxLength - 1).join("").trimEnd()}…`;
}

/**
 * The composer draws each paragraph as one line, with no gap. Mail clients give a bare paragraph a margin and an
 * empty one no height, so the sent message would gain a gap after every line and lose every blank one.
 * Zero margins and a line break in each empty paragraph make every reader draw what the writer saw.
 */
export function composedHtml(html: string): string {
	return html
		.replace(/<p(\s[^>]*)?>\s*<\/p>/gi, "<p$1><br></p>")
		.replace(/<p(\s[^>]*)?>/gi, (_tag, attributes: string = "") =>
			/\sstyle="/i.test(attributes)
				? `<p${attributes.replace(/\sstyle="/i, ' style="margin:0;')}>`
				: `<p style="margin:0"${attributes}>`,
		);
}

/** The plain part of composed HTML: one line per paragraph, as the composer shows it. */
export function composedText(html: string): string {
	return htmlToText(html.replace(/<\/p>\s*<p\b[^>]*>/gi, "<br>"));
}
