// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import { escapeHtml } from "./html-text.ts";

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

/**
 * A plain-text message as HTML: every line its own block with its own direction, so an Arabic line, an English
 * signature and a quoted line each read the right way, blank lines kept, and links live.
 */
export function plainTextToHtml(text: string): string {
	return text
		.replace(/\r\n?/g, "\n")
		.split("\n")
		.map((line) => {
			if (!line.trim()) return "<div><br></div>";
			const html = linkPieces(line)
				.map((piece) => (piece.href ? `<a href="${escapeHtml(piece.href)}">${escapeHtml(piece.text)}</a>` : escapeHtml(piece.text)))
				.join("");
			return `<div dir="auto">${html}</div>`;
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
