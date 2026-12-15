import { bidiParagraphs, bidiRuns, textDirection, type Direction } from "./bidi.ts";
import { MERGE_FIELD_HTML } from "./bulk-template.ts";
import { decodeHtmlEntities } from "./html-entities.ts";
import { composedText } from "./html-text.ts";
import type { MailboxSignature, SignatureLogo } from "./mailbox-signature-settings.ts";
import { OWNER_BLANK_ATTRIBUTE } from "./owner-blanks.ts";

/**
 * A message is built from typed parts: the greeting, the body written for this message (paragraphs with owner blanks
 * as inline nodes), one sign-off line, the From mailbox's signature block and the quoted history. The composer edits
 * them as nodes, a draft is saved as their HTML, and the mail that goes out (HTML and text) is rendered from them, so
 * nothing ever has to find a greeting, a closing or a signature again by reading the words.
 */
export type SignatureBlock = { text: string; logo?: SignatureLogo };
export type SignOff = { text: string; edited: boolean };
export type QuotedHistory = { kind: "forward"; html: string };
export type MessageParts = {
	greeting: string;
	body: string;
	signOff: SignOff | null;
	signature: SignatureBlock | null;
	quoted: QuotedHistory | null;
};

export const MESSAGE_PART_ATTRIBUTE = "data-mail-part";
export const SIGN_OFF_EDITED_ATTRIBUTE = "data-mail-edited";
export const SIGNATURE_LOGO_ATTRIBUTE = "data-mail-signature-logo";
export const QUOTED_KIND_ATTRIBUTE = "data-mail-quoted";
export type MessagePartName = "greeting" | "sign-off" | "signature" | "quoted";

export const EMPTY_PARTS: MessageParts = { greeting: "", body: "", signOff: null, signature: null, quoted: null };
export const QUOTED_STYLE = "border-inline-start:2px solid #999;padding-inline-start:0.75em;margin-block:0.75em";
const LOGO_SIZE = 48;

export function escapeHtml(text: string): string {
	return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

const dirAttribute = (text: string, fallback?: Direction | null) => {
	const dir = textDirection(text) ?? fallback;
	return dir ? ` dir="${dir}"` : "";
};

function signatureLogoHtml(logo: SignatureLogo) {
	return `<img ${SIGNATURE_LOGO_ATTRIBUTE}="" src="${escapeHtml(logo.url)}" alt="${escapeHtml(logo.alt)}" width="${LOGO_SIZE}" height="${LOGO_SIZE}" style="display:inline-block;width:${LOGO_SIZE}px;height:${LOGO_SIZE}px;border:0">`;
}

/** The signature's lines, each in its own direction with its other-direction runs isolated, as the bidi text component draws them. */
function signatureInnerHtml(signature: SignatureBlock) {
	return bidiParagraphs(signature.text).map(({ dir, runs }) => `<div${dir ? ` dir="${dir}"` : ""}>${runs.some(({ text }) => text)
		? runs.map(({ text, dir: own }) => own ? `<span data-mail-run="" dir="${own}">${escapeHtml(text)}</span>` : escapeHtml(text)).join("")
		: "<br>"}</div>`).join("") + (signature.logo ? `<div>${signatureLogoHtml(signature.logo)}</div>` : "");
}

/**
 * The parts as HTML. A draft is saved as it and the composer loads it; sent, each part also carries the spacing every
 * mail client draws as the composer showed it (no paragraph margins, the space between parts set by the parts, never
 * by blank lines) and each paragraph its own direction. Both keep the part markers, so a message opened again (Undo
 * send, a sent copy) reads back as the same parts.
 */
export function partsToHtml(parts: MessageParts, { sent = false }: { sent?: boolean } = {}): string {
	const language = sent ? partsDirection(parts) : null;
	const style = (value: string) => sent ? ` style="${value}"` : "";
	const greeting = parts.greeting ? `<p ${MESSAGE_PART_ATTRIBUTE}="greeting"${style("margin:0 0 1em")}${dirAttribute(parts.greeting, language)}>${escapeHtml(parts.greeting)}</p>` : "";
	const signOff = parts.signOff ? `<p ${MESSAGE_PART_ATTRIBUTE}="sign-off"${parts.signOff.edited ? ` ${SIGN_OFF_EDITED_ATTRIBUTE}=""` : ""}${style("margin:1em 0 0")}${dirAttribute(parts.signOff.text, language)}>${escapeHtml(parts.signOff.text)}</p>` : "";
	const signature = parts.signature ? `<div ${MESSAGE_PART_ATTRIBUTE}="signature"${style(`margin:${parts.signOff ? 0 : "1em"} 0 0`)}${dirAttribute(parts.signature.text, language)}>${signatureInnerHtml(parts.signature)}</div>` : "";
	const quoted = parts.quoted ? `<div ${MESSAGE_PART_ATTRIBUTE}="quoted" ${QUOTED_KIND_ATTRIBUTE}="${parts.quoted.kind}" style="${QUOTED_STYLE}">${sent ? composedBody(parts.quoted.html, null) : parts.quoted.html}</div>` : "";
	const body = sent ? composedBody(parts.body, language) : parts.body || "<p></p>";
	return greeting + body + signOff + signature + quoted;
}

const partOpen = (name: MessagePartName) => new RegExp(`<(p|div)\\b[^>]*\\s${MESSAGE_PART_ATTRIBUTE}=(["'])${name}\\2[^>]*>`, "giu");

/** The last opening tag of a part in `html`, when that part runs to the end of it. */
function trailingPart(html: string, name: MessagePartName) {
	const opens = [...html.matchAll(partOpen(name))];
	const open = opens.at(-1);
	if (!open) return null;
	const tag = open[1]!.toLowerCase();
	const close = `</${tag}>`;
	const rest = html.slice(open.index + open[0].length).trimEnd();
	if (!rest.toLowerCase().endsWith(close)) return null;
	const inner = rest.slice(0, rest.length - close.length);
	// A sign-off is one paragraph: anything after its own close tag belongs to someone else.
	if (tag === "p" && /<\/p>/iu.test(inner)) return null;
	return { start: open.index, openTag: open[0], inner };
}

/** The text of a piece of part HTML: line breaks kept, tags gone, entities read. */
export const textOf = (html: string) => decodeHtmlEntities(html.replace(/<br\b[^>]*>/giu, "\n").replace(/<[^>]*>/gu, ""));
/** The writer's own words: a merge field is filled with each recipient's value, so it never sets a direction (as in the composer). */
const writtenText = (html: string) => textOf(html.replace(MERGE_FIELD_HTML, ""));
const attribute = (tag: string, name: string) =>
	new RegExp(`\\s${name}=(["'])([\\s\\S]*?)\\1`, "iu").exec(tag)?.[2];

/** A signature block from the inside of its part (the composer's parse rule reads the same way). */
export function signatureFromHtml(inner: string): SignatureBlock {
	const image = /<img\b[^>]*>/iu.exec(inner)?.[0];
	const lines = [...inner.replace(/<img\b[^>]*>/giu, "").matchAll(/<div\b[^>]*>([\s\S]*?)<\/div>/giu)]
		// An empty line is written as a lone <br> to keep its height; it is an empty line, not a line break.
		.map(([, line]) => /^\s*<br\b[^>]*>\s*$/iu.test(line!) ? "" : textOf(line!));
	while (lines.length && !lines.at(-1)) lines.pop();
	const url = image && attribute(image, "src");
	return { text: lines.join("\n"), ...(url ? { logo: { url: decodeHtmlEntities(url), alt: decodeHtmlEntities(attribute(image!, "alt") ?? "") } } : {}) };
}

/** The parts of HTML written by `partsToHtml` or by the composer; HTML that carries no parts is all body. */
export function htmlToParts(html: string): MessageParts {
	let rest = html.trim();
	const parts: MessageParts = { ...EMPTY_PARTS };
	const quoted = [...rest.matchAll(partOpen("quoted"))][0];
	if (quoted && rest.slice(quoted.index + quoted[0].length).trimEnd().toLowerCase().endsWith("</div>")) {
		const inner = rest.slice(quoted.index + quoted[0].length).trimEnd();
		parts.quoted = { kind: "forward", html: inner.slice(0, inner.length - "</div>".length) };
		rest = rest.slice(0, quoted.index).trimEnd();
	}
	const signature = trailingPart(rest, "signature");
	if (signature) {
		parts.signature = signatureFromHtml(signature.inner);
		rest = rest.slice(0, signature.start).trimEnd();
	}
	const signOff = trailingPart(rest, "sign-off");
	if (signOff) {
		parts.signOff = { text: textOf(signOff.inner), edited: new RegExp(`\\s${SIGN_OFF_EDITED_ATTRIBUTE}[\\s=>]`, "iu").test(signOff.openTag) };
		rest = rest.slice(0, signOff.start).trimEnd();
	}
	const greeting = /^<p\b[^>]*>([\s\S]*?)<\/p>/iu.exec(rest);
	if (greeting && partOpen("greeting").test(greeting[0].slice(0, greeting[0].indexOf(">") + 1))) {
		parts.greeting = textOf(greeting[1]!);
		rest = rest.slice(greeting[0].length).trimStart();
	}
	parts.body = rest;
	return parts;
}

const RUN = /<span data-mail-run="" dir="(?:ltr|rtl)">([^<]*)<\/span>/giu;

/** Inside a paragraph, each run of the other direction (a phone number in Arabic, an Arabic name in English) is isolated. */
function isolatedRuns(inner: string, dir: Direction | null) {
	const plain = inner.replace(RUN, "$1");
	if (!dir) return plain;
	// A merge field is one piece: the key the template fills is never cut into runs.
	return plain.split(new RegExp(`(${MERGE_FIELD_HTML.source}|<[^>]*>)`, "iu")).map((piece, index) => index % 2 ? piece :
		bidiRuns(decodeHtmlEntities(piece), dir).map(({ text, dir: own }) =>
			own ? `<span data-mail-run="" dir="${own}">${escapeHtml(text)}</span>` : escapeHtml(text)).join("")).join("");
}

/** Each paragraph of the body takes its own direction; an empty one keeps the direction above it and keeps its height. */
function composedBody(body: string, start: Direction | null) {
	let above = start;
	return body.replace(/<(p|h[1-6])\b([^>]*)>([\s\S]*?)<\/\1>/giu, (_whole, tag: string, attributes: string, inner: string) => {
		const own = textDirection(writtenText(inner));
		const dir = own ?? above;
		if (own) above = own;
		const paragraph = tag.toLowerCase() === "p";
		let style = "";
		const rest = attributes.replace(/\sdir=(["'])[^"']*\1/iu, "").replace(/\sstyle=(["'])([^"']*)\1/iu, (_style, _quote, value: string) => {
			style = paragraph ? value.replace(/margin(?:-block)?\s*:[^;]*;?/giu, "") : value;
			return "";
		});
		const declarations = [paragraph ? "margin:0" : "", style.replace(/^[\s;]+|[\s;]+$/gu, "")].filter(Boolean).join(";");
		const content = /\S|<(?:img|br)\b/iu.test(inner) ? isolatedRuns(inner, dir) : "<br>";
		return `<${tag}${rest}${declarations ? ` style="${declarations}"` : ""}${dir ? ` dir="${dir}"` : ""}>${content}</${tag}>`;
	});
}

/** Text that is only blanks still to fill, images or nothing: what an owner blank or an inline image leaves in text. */
const bodyText = (body: string) => composedText(body.replace(
	new RegExp(`<span\\b[^>]*\\s${OWNER_BLANK_ATTRIBUTE}=(["'])([^"']*)\\1[^>]*>[\\s\\S]*?<\\/span>`, "giu"), (_whole, _quote, label: string) => `[${label}]`));

/** What goes out, rendered from the parts: the HTML and its plain-text twin. */
export function messageMime(html: string): { html: string; text: string } {
	const parts = htmlToParts(html);
	const text = [
		parts.greeting,
		bodyText(parts.body),
		[parts.signOff?.text, parts.signature?.text].filter(Boolean).join("\n"),
		parts.quoted ? composedText(parts.quoted.html) : "",
	].map((block) => block?.trim()).filter(Boolean).join("\n\n");
	return { html: partsToHtml(parts, { sent: true }), text };
}

/** The direction the message as a whole is written in: its greeting and body, not the signature or the history. */
export function partsDirection(parts: Pick<MessageParts, "greeting" | "body">): Direction | null {
	// Each block its own line, as the composer reads it: words of two paragraphs never run together into one.
	return textDirection(`${parts.greeting}\n${writtenText(parts.body.replace(/<\/(?:p|div|li|h[1-6]|blockquote)>/giu, "$&\n"))}`);
}

/** Whether anything is written for this message: words, an image or a blank (the signature and history are not). */
export function partsHaveWriting(parts: Pick<MessageParts, "greeting" | "body">) {
	return Boolean(parts.greeting.trim() || textOf(parts.body).replace(/\u00a0/gu, " ").trim() ||
		/<(?:img|hr|table|iframe|video|audio|svg)\b/iu.test(parts.body) || partsBlankCount(parts));
}

/** How many owner blanks the parts still hold: they hold Send. */
export function partsBlankCount(parts: Pick<MessageParts, "greeting" | "body">) {
	return [...parts.body.matchAll(new RegExp(`<span\\b[^>]*\\s${OWNER_BLANK_ATTRIBUTE}=`, "giu"))].length;
}

export const DEFAULT_SIGN_OFF = { ltr: "Best regards,", rtl: "مع أطيب التحيات،" } as const;

/**
 * A mailbox's sign-off setting is one text: its first line is the closing ("Best regards,") when more lines follow it
 * and it ends as a closing does, with a comma; the rest is the signature block. A setting of one line is all block.
 */
export function splitSignatureSetting(text: string): { closing: string; block: string } {
	const lines = text.replace(/\r\n?/g, "\n").trim().split("\n");
	const first = lines[0]?.trim() ?? "";
	return lines.length > 1 && /[,،]$/u.test(first)
		? { closing: first, block: lines.slice(1).join("\n").trim() }
		: { closing: "", block: lines.join("\n").trim() };
}

/** The closing the code writes for a message in this direction: the mailbox's own when it is in that script. */
export function signOffFor(closing: string, dir: Direction | null): string {
	if (!closing) return "";
	const want = dir ?? "ltr";
	return textDirection(closing) === want ? closing : DEFAULT_SIGN_OFF[want];
}

/** A mailbox's signature setting as the composer's parts: its closing and its block; null when it signs nothing. */
export function mailboxSignature(setting: MailboxSignature | undefined): { closing: string; block: SignatureBlock } | null {
	if (!setting?.enabled || (!setting.text.trim() && !setting.logo)) return null;
	const { closing, block } = splitSignatureSetting(setting.text);
	return { closing, block: { text: block, ...(setting.logo ? { logo: setting.logo } : {}) } };
}

/** The sign-off and signature a message opens with, in the direction it will be written in. */
export function signatureParts(setting: MailboxSignature | undefined, dir: Direction | null): Pick<MessageParts, "signOff" | "signature"> {
	const signature = mailboxSignature(setting);
	const text = signature ? signOffFor(signature.closing, dir) : "";
	return { signOff: text ? { text, edited: false } : null, signature: signature?.block ?? null };
}
