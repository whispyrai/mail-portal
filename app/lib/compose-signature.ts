import type { SignatureLogo } from "../../shared/mailbox-signature-settings.ts";

// The blocks compose seeds and then has to find again. The attribute names are
// exported separately because the editor schema matches on the bare attribute,
// while the body builders write the whole `name="value"` pair inline.
export const MAIL_BLOCK_VERSION = "v1";
export const MAIL_SIGNATURE_ATTRIBUTE = "data-mail-signature";
export const FORWARDED_MESSAGE_ATTRIBUTE = "data-mail-forwarded-message";
export const QUOTED_REPLY_ATTRIBUTE = "data-mail-quoted-reply";

export const MAIL_SIGNATURE_MARKER = `${MAIL_SIGNATURE_ATTRIBUTE}="${MAIL_BLOCK_VERSION}"`;
export const FORWARDED_MESSAGE_MARKER = `${FORWARDED_MESSAGE_ATTRIBUTE}="${MAIL_BLOCK_VERSION}"`;
// No writer pairs QUOTED_REPLY_ATTRIBUTE with a value any more - replies stopped
// quoting the message they answer - but the attribute stays: drafts saved before
// that change still carry a quote block and must keep being read as a tail.

export type ComposeSignatureMode =
	| "new"
	| "reply"
	| "reply-all"
	| "forward"
	| "draft";

export type ComposeSignatureInsertionResult = {
	bodyHtml: string;
	inserted: boolean;
	reason: "inserted" | "duplicate" | "draft";
};

export type DelayedComposeSignaturePlan =
	| { action: "insert"; bodyHtml: string }
	| { action: "offer-manual"; bodyHtml: string }
	| {
			action: "none";
			bodyHtml: string;
			reason: "disabled" | "draft" | "duplicate";
	  };

const SIGNATURE_BLOCK_SOURCE =
	String.raw`<div\b(?=[^>]*\bdata-mail-signature\s*=\s*(["'])v1\1)[^>]*>[\s\S]*?<\/div\s*>`;
// A forwarded block and a quoted reply are both "someone else's words, at the
// end". Signatures go above them and AI rewrites never touch them. Only forwards
// still seed one; the quoted-reply arm is kept for drafts persisted back when
// replies quoted their original.
const QUOTED_TAIL_OPEN_SOURCE =
	String.raw`<(?:div|blockquote)\b(?=[^>]*\b(?:data-mail-forwarded-message|data-mail-quoted-reply)\s*=\s*(["'])v1\1)[^>]*>`;

function signatureBlockPattern(global = false): RegExp {
	return new RegExp(SIGNATURE_BLOCK_SOURCE, global ? "gi" : "i");
}

function quotedTailIndex(bodyHtml: string): number {
	return bodyHtml.search(new RegExp(QUOTED_TAIL_OPEN_SOURCE, "i"));
}

function authoredContent(bodyHtml: string): string {
	const index = quotedTailIndex(bodyHtml);
	return index >= 0 ? bodyHtml.slice(0, index) : bodyHtml;
}

function quotedTail(bodyHtml: string): string | null {
	const index = quotedTailIndex(bodyHtml);
	return index >= 0 ? bodyHtml.slice(index) : null;
}

function normalizePlainText(value: string): string {
	return value.replace(/\r\n?/g, "\n");
}

function escapeHtml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

const ENGLISH_CLOSING = "Best regards,";
const ARABIC_CLOSING = "مع أطيب التحيات،";
const ENGLISH_CLOSE = /^(?:best(?: regards)?|(?:kind|warm) regards|regards|cheers|sincerely|thanks(?: again)?|thank you)[,!.]?$/i;
const ARABIC_CLOSE = /^(?:مع (?:أطيب|خالص) التحيات|تحياتي|مع التحية)[،,.!]?$/u;
const plain = (value: string) => value.replace(/<[^>]*>|&[\w#]+;/g, " ");

export function localizeComposeSignature(bodyHtml: string, context = ""): string {
	const written = plain(extractAiAuthoredContent(bodyHtml));
	const authored = /\p{L}/u.test(written) ? written : plain(context);
	const arabicLetters = (authored.match(/\p{Script=Arabic}/gu) ?? []).length;
	const letters = (authored.match(/\p{L}/gu) ?? []).length;
	if (!letters) return bodyHtml;
	const arabic = arabicLetters > letters / 2;
	const index = quotedTailIndex(bodyHtml);
	const localized = authoredContent(bodyHtml).replace(signatureBlockPattern(), (block) =>
		(!arabic && !/\bdir=["']rtl["']/i.test(block) && !block.includes(ARABIC_CLOSING)) ? block : block.replace(/^<div\b[^>]*>/i, (tag) => tag
			.replace(/\sdir=(?:"[^"]*"|'[^']*')/i, "")
			.replace(/\sstyle=(["'])(.*?)\1/i, (_match, quote: string, styles: string) => {
				const properties = styles.split(";").filter((style) => style.trim() && !/^\s*text-align\s*:/i.test(style));
				return ` style=${quote}${[...properties, `text-align:${arabic ? "right" : "left"}`].join(";")}${quote}`;
			})
			.replace(/>$/, ` dir="${arabic ? "rtl" : "ltr"}">`))
			.replace(/^(<div\b[^>]*>(?:<p\b[^>]*>)?)([^<]*)(?=<br\s*\/?\s*>|<\/p>|<\/div>)/i,
				(_match, prefix: string, closing: string) => {
					if (arabic && ENGLISH_CLOSE.test(closing.trim())) return prefix + ARABIC_CLOSING;
					if (!arabic && closing.trim() === ARABIC_CLOSING) return prefix + ENGLISH_CLOSING;
					if (arabic && !ARABIC_CLOSE.test(closing.trim()) && !/\p{Script=Arabic}/u.test(closing)) {
						return prefix + ARABIC_CLOSING + "<br>" + closing;
					}
					return prefix + closing;
				})
			.replace(/(^|<br\s*\/?\s*>|<p\b[^>]*>)(?:The (WiserChat|Marquista) team|فريق (WiserChat|Marquista))(?=<br\s*\/?\s*>|<\/p>|<\/div>)/gi,
				(_match, prefix: string, english?: string, arabicBrand?: string) =>
					prefix + (arabic ? "فريق " + (english ?? arabicBrand) : "The " + (english ?? arabicBrand) + " team")),
	);
	return index < 0 ? localized : localized + bodyHtml.slice(index);
}

function includesUnmarkedSignature(bodyHtml: string, signatureText: string) {
	const normalize = (value: string) => value.toLowerCase().replace(/&nbsp;|\s+/g, " ").trim();
	const expected = normalizePlainText(escapeHtml(signatureText)).split("\n").map(normalize).filter(Boolean);
	if (!expected.length) return false;
	const lines = authoredContent(bodyHtml).replace(/<br\b[^>]*>|<\/(?:div|p)\s*>/gi, "\n").replace(/<[^>]*>/g, "").trim().split("\n").map(normalize);
	const exact = (tail: string[]) => tail.join("\n") === expected.join("\n");
	const closing = (line: string) => ENGLISH_CLOSE.test(line) || ARABIC_CLOSE.test(line);
	return lines.some((_, index) => {
		if (!index || !lines.slice(0, index).some(Boolean)) return false;
		const tail = lines.slice(index).filter(Boolean);
		if (expected.length > 1 && exact(tail)) return true;
		if (expected.length === 1 && !lines[index - 1] && exact(tail)) return true;
		if (!tail[0] || !closing(tail[0])) return false;
		return exact(tail.slice(1)) || !!expected[0] && closing(expected[0]) &&
			tail.length > 1 && tail.slice(1).join("\n") === expected.slice(1).join("\n");
	});
}

export function renderComposeSignature(text: string, logo?: SignatureLogo): string {
	const body = escapeHtml(normalizePlainText(text)).replace(/\n/g, "<br>");
	if (!logo) return `<div ${MAIL_SIGNATURE_MARKER} dir="auto" style="margin-top:1em;text-align:start">${body}</div>`;
	const image = `<img data-mail-signature-logo="v1" src="${escapeHtml(logo.url)}" alt="${escapeHtml(logo.alt)}" width="48" height="48" style="display:inline-block;width:48px;height:48px;border:0">`;
	return `<div ${MAIL_SIGNATURE_MARKER} dir="auto" style="margin-top:1em;text-align:start"><p>${body}<br>${image}</p></div>`;
}

export function extractComposeSignature(bodyHtml: string): string | null {
	return bodyHtml.match(signatureBlockPattern())?.[0] ?? null;
}

export function hasComposeSignature(bodyHtml: string): boolean {
	return extractComposeSignature(bodyHtml) !== null;
}

/** The signature goes with the empty line the editor keeps after it, so taking one out and putting one back adds nothing. */
export function removeComposeSignatures(bodyHtml: string): string {
	return bodyHtml.replace(new RegExp(String.raw`${SIGNATURE_BLOCK_SOURCE}(?:\s*<p\b[^>]*>(?:\s|<br\b[^>]*>)*<\/p>)*`, "gi"), "");
}

/**
 * Returns only the content authored for the current message. Stable signature
 * and forwarded-message blocks are deliberately excluded from AI context.
 */
export function extractAiAuthoredContent(bodyHtml: string): string {
	return removeComposeSignatures(authoredContent(bodyHtml));
}

export function hasAiAuthoredContent(bodyHtml: string): boolean {
	const authored = extractAiAuthoredContent(bodyHtml);
	if (/<(?:img|hr|table|iframe|video|audio|svg)\b/i.test(authored)) {
		return true;
	}
	return authored
		.replace(/<br\s*\/?>/gi, " ")
		.replace(/<[^>]*>/g, "")
		.replace(/&nbsp;|&#160;|&#x0*a0;/gi, " ")
		.trim().length > 0;
}

export function insertComposeSignature(
	bodyHtml: string,
	signatureText: string,
	mode: ComposeSignatureMode,
	logo?: SignatureLogo,
): ComposeSignatureInsertionResult {
	if (mode === "draft") {
		return { bodyHtml, inserted: false, reason: "draft" };
	}
	if (hasComposeSignature(authoredContent(bodyHtml)) || includesUnmarkedSignature(bodyHtml, signatureText)) {
		return { bodyHtml, inserted: false, reason: "duplicate" };
	}
	const signature = renderComposeSignature(signatureText, logo);
	const tailIndex = quotedTailIndex(bodyHtml);
	return {
		bodyHtml: tailIndex >= 0
			? `${bodyHtml.slice(0, tailIndex)}${signature}${bodyHtml.slice(tailIndex)}`
			: `${bodyHtml || "<p><br></p>"}${signature}`,
		inserted: true,
		reason: "inserted",
	};
}

export function planDelayedComposeSignature(input: {
	bodyHtml: string;
	signatureText: string;
	logo?: SignatureLogo;
	enabled: boolean;
	mode: ComposeSignatureMode;
	pristine: boolean;
}): DelayedComposeSignaturePlan {
	if (input.mode === "draft") {
		return { action: "none", bodyHtml: input.bodyHtml, reason: "draft" };
	}
	if (!input.enabled) {
		return { action: "none", bodyHtml: input.bodyHtml, reason: "disabled" };
	}
	if (hasComposeSignature(authoredContent(input.bodyHtml))) {
		return { action: "none", bodyHtml: input.bodyHtml, reason: "duplicate" };
	}
	if (!input.pristine) {
		return { action: "offer-manual", bodyHtml: input.bodyHtml };
	}
	return {
		action: "insert",
		bodyHtml: insertComposeSignature(
			input.bodyHtml,
			input.signatureText,
			input.mode,
			input.logo,
		).bodyHtml,
	};
}

export function insertComposeSignatureManually(
	bodyHtml: string,
	signatureText: string,
	mode: ComposeSignatureMode,
	logo?: SignatureLogo,
): ComposeSignatureInsertionResult {
	return insertComposeSignature(bodyHtml, signatureText, mode, logo);
}

/** Replace authored text while keeping the mailbox signature and the quoted tail. */
export function replaceWithAiDraft(
	currentBodyHtml: string,
	aiDraftHtml: string,
): string {
	return `${aiDraftHtml}${hasComposeSignature(aiDraftHtml) ? "" : extractComposeSignature(authoredContent(currentBodyHtml)) ?? ""}${quotedTail(currentBodyHtml) ?? ""}`;
}
