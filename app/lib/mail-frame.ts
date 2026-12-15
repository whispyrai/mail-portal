// The one way a message body is shown, on every width: prepared once, drawn in a sandboxed frame that runs no
// script, fitted to the frame's width and sized to everything it occupies.
import DOMPurify from "dompurify";
import { mailImagePath, remoteImageUrl } from "../../shared/mail-images.ts";
import { isPlainTextBody, linkPieces, plainTextToHtml, withoutViewportHeights } from "./mail-body.ts";

export type MailAttachment = { id: string; content_id?: string | null; mimetype?: string | null };

export type MailFrameOptions = {
	messageId: string;
	mailboxId?: string;
	attachments?: readonly MailAttachment[];
	/** Suspected or reported phishing: the body shows without working links. */
	linksOff?: boolean;
	/** Mail someone sent us: its quoted history folds away behind "Show quoted text". */
	received?: boolean;
};

export type PreparedMail = {
	html: string;
	/** The message's direction, from its first letters. */
	rtl: boolean;
	textLength: number;
	hasImages: boolean;
	/** Some picture loads through our image route, never from the sender. */
	privateImages: boolean;
	/** The sender laid it out (colours, backgrounds, widths, a stylesheet): it keeps its own look on a white card. */
	designed: boolean;
	/** The folded history carries a design of its own, so unfolding it puts the mail on the card. */
	quotedDesign: boolean;
	/** A quoted history follows the new text and starts folded. */
	quoted: boolean;
	rootStyle: string;
};

/** Stands in for a picture that cannot be shown: it draws nothing and logs nothing. */
const PICTURE_ATTRIBUTES = ["srcset", "src", "background"] as const;
const NOTHING = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
const LINK_HINT = /https?:\/\/|www\.|@/i;
const OWN_DIRECTION_BLOCKS = "p, div, li, h1, h2, h3, h4, h5, h6, blockquote, pre, dd, dt, td, th";
const DESIGN_MARKS = "style, [bgcolor], [background], font[color], table[width], :not(img)[style*='color' i], :not(img)[style*='background' i], :not(img)[style*='width' i]";
const QUOTE_STARTS = ".gmail_quote_container, .gmail_quote, blockquote[type='cite' i], #divRplyFwdMsg, #appendonsend, .yahoo_quoted, .moz-cite-prefix, [data-mail-quoted-reply]";
const ATTRIBUTION = /^(?:On\s[\s\S]{1,300}\swrote:|-{2,}\s*Original Message\s*-{2,})$/i;
const FORWARDED = /^\W*(?:-+\s*Forwarded message|Begin forwarded message)/i;

let linkTargetHookRegistered = false;
function ensureLinkTargetHook() {
	if (linkTargetHookRegistered) return;
	linkTargetHookRegistered = true;
	// A link opens a new tab; inside the frame it would replace the message with the linked page.
	DOMPurify.addHook("afterSanitizeAttributes", (node) => {
		if (node.nodeName === "A") {
			node.setAttribute("target", "_blank");
			node.setAttribute("rel", "noopener noreferrer");
		}
	});
}

/** A static file this app serves (its icons), named by its full address: the frame loads it from here. */
function ownAsset(value: string): string | null {
	try {
		const url = new URL(value.trim());
		return url.origin === location.origin && !url.pathname.startsWith("/api/") && !url.username && !url.password ? url.href : null;
	} catch {
		return null;
	}
}

const contentId = (value: string) => value.trim().replace(/^cid:/i, "").replace(/^<|>$/g, "").trim().toLowerCase();

function linkifyTextNodes(root: DocumentFragment) {
	const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
	const targets: Text[] = [];
	for (let node = walker.nextNode(); node; node = walker.nextNode()) {
		if (LINK_HINT.test(node.nodeValue ?? "") && !node.parentElement?.closest("a, style, title, textarea")) targets.push(node as Text);
	}
	for (const node of targets) {
		const pieces = linkPieces(node.nodeValue ?? "");
		if (!pieces.some((piece) => piece.href)) continue;
		const fragment = document.createDocumentFragment();
		for (const piece of pieces) {
			if (!piece.href) {
				fragment.append(piece.text);
				continue;
			}
			const anchor = document.createElement("a");
			anchor.href = piece.href;
			anchor.target = "_blank";
			anchor.rel = "noopener noreferrer";
			anchor.textContent = piece.text;
			fragment.append(anchor);
		}
		node.replaceWith(fragment);
	}
}

/** Folds the quoted history: the first quote that follows new text, and everything after it. */
function markQuote(content: DocumentFragment, plain: boolean) {
	let start: Element | null | undefined = content.querySelector(QUOTE_STARTS);
	if (plain) {
		const lines = [...content.children];
		const first = lines.findIndex((line, index) => (ATTRIBUTION.test(line.textContent?.trim() ?? "") || line.textContent?.startsWith(">")) &&
			lines.slice(index + 1).every((rest) => !rest.textContent?.trim() || rest.textContent.startsWith(">")) &&
			lines.slice(index + 1).some((rest) => rest.textContent?.startsWith(">")));
		start = lines[first];
	} else if (!start) {
		// A quote with no client's mark: a final blockquote under an "On … wrote:" line.
		const quote = [...content.querySelectorAll("blockquote")].at(-1);
		const attribution = quote?.previousElementSibling;
		if (quote && attribution && /\swrote:\s*$/i.test(attribution.textContent ?? "")) start = attribution;
	}
	if (!start || FORWARDED.test(start.textContent ?? "")) return false;
	const before = document.createRange();
	before.setStart(content, 0);
	before.setEndBefore(start);
	if (!/[\p{L}\p{N}]/u.test(before.cloneContents().textContent ?? "")) return false;
	start.setAttribute("data-mail-quote", "");
	for (let node: Element | null = start; node; node = node.parentElement) {
		for (let next: Node | null = node.nextSibling; next; next = next.nextSibling) {
			if (next instanceof Element) next.setAttribute("data-mail-quote", "");
			else if (next.nodeType === Node.TEXT_NODE && next.textContent?.trim()) {
				const wrap = document.createElement("span");
				wrap.setAttribute("data-mail-quote", "");
				next.parentNode!.insertBefore(wrap, next);
				wrap.appendChild(next);
				next = wrap;
			}
		}
	}
	return true;
}

/** Prepares a body for its frame: sanitised, links fixed, every image pointed at our own origin, quotes marked. */
export function prepareMail(body: string, { messageId, mailboxId, attachments, linksOff = false, received = false }: MailFrameOptions): PreparedMail {
	ensureLinkTargetHook();
	const plain = isPlainTextBody(body);
	const source = plain ? plainTextToHtml(body) : body;
	let privateImages = false;
	const remote = (value: string) => {
		// A picture this app serves itself (the signature logo in our own mail) loads from here, as the frame's policy
		// allows; the image route is for other people's servers. Never anything under /api/.
		const own = ownAsset(value);
		if (own) return own;
		const url = remoteImageUrl(value);
		if (!url || !mailboxId) return null;
		privateImages = true;
		return new URL(mailImagePath(mailboxId, url), location.origin).href;
	};
	const css = (text: string) => withoutViewportHeights(text).replace(/url\(\s*(["']?)([^)'"]*)\1\s*\)/gi, (match, _quote: string, value: string) => {
		const url = remote(value);
		return url ? `url("${url}")` : /^data:image\//i.test(value.trim()) ? match : "none";
	});

	// The <body> tag goes with sanitising, so its look is carried onto the frame's own root.
	const bodyTag = /<body\b([^>]*)>/i.exec(source)?.[1] ?? "";
	const shell = document.createElement("template");
	shell.innerHTML = DOMPurify.sanitize(`<div ${bodyTag}></div>`, { ADD_ATTR: ["bgcolor", "background", "text"] });
	const bodyAttributes = shell.content.firstElementChild;
	const background = remote(bodyAttributes?.getAttribute("background") ?? "");
	const rootStyle = css([
		bodyAttributes?.getAttribute("bgcolor") && `background-color:${bodyAttributes.getAttribute("bgcolor")}`,
		background && `background-image:url("${background}")`,
		bodyAttributes?.getAttribute("text") && `color:${bodyAttributes.getAttribute("text")}`,
		bodyAttributes?.getAttribute("style"),
	].filter(Boolean).join(";"));

	const template = document.createElement("template");
	template.innerHTML = DOMPurify.sanitize(source, {
		USE_PROFILES: { html: true },
		ADD_ATTR: ["target"],
		FORBID_ATTR: ["data-attachment-id", "data-inline-picture", "data-mail-quote"],
		// Nothing but pictures loads in the frame: a sender's stylesheet, fonts and media would only log refusals.
		FORBID_TAGS: ["link", "video", "audio", "track"],
		FORCE_BODY: true,
	});
	const content = template.content;
	// The card is always light: a sender's dark-mode rules never apply, its light ones always do.
	for (const style of content.querySelectorAll("style")) {
		style.textContent = css((style.textContent ?? "").replace(/@import[^;]*;/gi, "").replace(/@font-face\s*\{[^}]*\}/gi, ""))
			.replace(/prefers-color-scheme\s*:\s*(dark|light)/gi, (_, scheme: string) => (scheme.toLowerCase() === "dark" ? "max-width: -1px" : "min-width: 0px"));
	}
	for (const element of content.querySelectorAll("[style]")) element.setAttribute("style", css(element.getAttribute("style") ?? ""));

	if (linksOff) {
		for (const link of content.querySelectorAll("a[href], area[href]")) {
			link.removeAttribute("href");
			link.setAttribute("style", `${link.getAttribute("style") ?? ""};color:inherit!important;text-decoration:none!important;cursor:text!important`);
		}
	} else {
		linkifyTextNodes(content);
	}
	// A link with no words (a tracker's hidden link, or one around a picture) would underline a space: a stray dot.
	for (const link of content.querySelectorAll<HTMLElement>("a")) if (!link.textContent?.trim()) link.style.setProperty("text-decoration", "none", "important");

	// Pictures: remote ones through our image route, embedded ones from the message's own attachments.
	const inline = new Map((attachments ?? []).filter((item) => typeof item.content_id === "string" && typeof item.id === "string").map((item) => [contentId(item.content_id!), item]));
	const embedded = (address: string) => {
		const attachment = inline.get(contentId(address));
		return attachment && mailboxId
			? `${location.origin}/api/v1/mailboxes/${encodeURIComponent(mailboxId)}/emails/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachment.id)}`
			: undefined;
	};
	let hasImages = !!background || content.querySelector("[background], [style*='url(' i]") !== null || /url\(/i.test([...content.querySelectorAll("style")].map((style) => style.textContent).join(""));
	for (const image of content.querySelectorAll("img")) {
		const width = Number(image.getAttribute("width"));
		const height = Number(image.getAttribute("height"));
		// A tracking pixel draws nothing; it is not asked for at all.
		if ((width > 0 && width <= 2) || (height > 0 && height <= 2)) {
			image.remove();
			continue;
		}
		const src = image.getAttribute("src")?.trim() ?? "";
		const attachment = /^cid:/i.test(src) ? inline.get(contentId(src)) : undefined;
		if (attachment) image.setAttribute("data-attachment-id", attachment.id);
		if (src && !/^data:image\//i.test(src)) {
			const url = /^cid:/i.test(src) ? embedded(src) : remote(src);
			if (url) image.setAttribute("src", url);
			// In a <picture> a <source> may still draw, through an img that has a src of its own.
			else if (image.parentElement?.tagName === "PICTURE") image.setAttribute("src", NOTHING);
			else image.removeAttribute("src");
		}
		if (image.hasAttribute("src") || image.hasAttribute("srcset")) hasImages = true;
		// A picture the message carries is also a plain link to itself, so it opens in a new tab wherever the frame
		// runs no click handler of ours (WebKit); where it does, the handler opens the preview instead.
		const own = attachment && embedded(src);
		if (own && !linksOff && !image.closest("a")) {
			const link = document.createElement("a");
			link.href = own;
			link.target = "_blank";
			link.rel = "noopener";
			link.setAttribute("data-inline-picture", "");
			link.style.setProperty("text-decoration", "none", "important");
			image.parentNode?.insertBefore(link, image);
			link.appendChild(image);
		}
	}
	for (const element of content.querySelectorAll("[srcset]")) {
		const candidates = (element.getAttribute("srcset") ?? "").split(/,\s+/).flatMap((candidate) => {
			const [address = "", ...descriptor] = candidate.trim().split(/\s+/);
			const url = /^cid:/i.test(address) ? embedded(address) : remote(address);
			return url ? [[url, ...descriptor].join(" ")] : [];
		});
		if (candidates.length) element.setAttribute("srcset", candidates.join(", "));
		else element.removeAttribute("srcset");
	}
	for (const element of content.querySelectorAll("[background]")) {
		const url = remote(element.getAttribute("background") ?? "");
		if (url) element.setAttribute("background", url);
		else element.removeAttribute("background");
	}
	for (const element of content.querySelectorAll("input[src]")) element.removeAttribute("src");

	// Pictures wait until the words are drawn and measured: the frame's load event, and with it the first height, would
	// otherwise wait for the slowest of them.
	for (const element of content.querySelectorAll("img[src]:not([src^='data:']), [srcset], [background]")) {
		for (const name of PICTURE_ATTRIBUTES) {
			const value = element.getAttribute(name);
			if (value === null || (name === "src" && value.startsWith("data:"))) continue;
			element.setAttribute(`data-mail-${name}`, value);
			element.removeAttribute(name);
		}
	}

	const quoted = received && markQuote(content, plain);
	// The card is for the sender's own design: a design that only lives in folded history waits until it is unfolded.
	const marks = [...content.querySelectorAll(DESIGN_MARKS)];
	const readable = content.cloneNode(true) as DocumentFragment;
	for (const style of readable.querySelectorAll("style")) style.remove();
	const rtl = /^[^A-Za-zÀ-ɏ֐-ࣿ]*[֐-ࣿ]/.test(readable.textContent ?? "");
	// A paragraph written the other way round from the message (Arabic in English mail, English in Arabic) aligns to its
	// own start, line by line, unless the sender aligned it.
	const otherWay = rtl ? /[A-Za-z]/ : /[֐-ࣿ]/;
	const lines = document.createTreeWalker(content, NodeFilter.SHOW_TEXT);
	for (let node = lines.nextNode(); node; node = lines.nextNode()) {
		if (!otherWay.test(node.nodeValue ?? "")) continue;
		const block = node.parentElement?.closest(OWN_DIRECTION_BLOCKS);
		if (block && !block.hasAttribute("dir") && !block.closest("[align], [style*='text-align' i], center")) block.setAttribute("data-own-align", "");
	}
	return {
		html: template.innerHTML,
		rtl,
		textLength: readable.textContent?.trim().length ?? 0,
		hasImages,
		privateImages,
		designed: !plain && (!!rootStyle || marks.some((mark) => !mark.closest("[data-mail-quote]"))),
		quotedDesign: !plain && marks.some((mark) => mark.closest("[data-mail-quote]")),
		quoted,
		rootStyle,
	};
}

/** The frame's document. No script runs in it: the sandbox withholds allow-scripts and the policy says so again. */
export function mailDocument({ html, rtl, designed, quotedDesign, rootStyle }: PreparedMail, mode = "light"): string {
	return `<!DOCTYPE html>
<html data-mail="${designed ? "designed" : "plain"}"${quotedDesign && !designed ? " data-quoted-design" : ""} data-mode="${mode === "dark" ? "dark" : "light"}">
<head>
<base target="_blank">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:">
<style>
/* The frame is as tall as its content, so nothing may size itself to the frame. */
html { overflow: hidden; height: auto !important; min-height: 0 !important; }
body { margin: 0; overflow-wrap: break-word; }
:where(body) { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Noto Sans Arabic", sans-serif; font-size: 14px; }
/* The root holds everything the sender places, fixed and absolute boxes included, so measuring it measures the mail. */
#mail-root { display: flow-root; contain: layout; box-sizing: border-box; }
:where(img) { max-width: 100%; }
img:not([src], [srcset], [data-mail-src], [data-mail-srcset]) { display: none !important; }
img:is([data-mail-src], [data-mail-srcset]) { visibility: hidden; }
img[data-mail-missing] { display: none !important; }
img[data-attachment-id] { cursor: zoom-in; }
html:not([data-quotes-open]) [data-mail-quote] { display: none !important; }
/* Each paragraph takes its direction from its own first words; a sender's explicit dir still wins. */
:where(p, div, li, h1, h2, h3, h4, h5, h6, blockquote, td, th, pre, dd, dt):not([dir]) { unicode-bidi: plaintext; }
:where(p, div, li, h1, h2, h3, h4, h5, h6, blockquote, pre, dd, dt):where(:not([dir])):where(:not([align])) { text-align: -webkit-match-parent; text-align: match-parent; }
:where(#mail-root, [data-own-align]) { text-align: start; }

/* Designed mail keeps the sender's look, on a white card in either theme. */
html[data-mail="designed"] { color-scheme: light; background: #ffffff; color: #000000; }
html[data-mail="designed"][data-mode="dark"] #mail-root { padding: 12px 16px; }

/* Plain mail reads like the app around it, in its theme. */
html[data-mail="plain"] { color-scheme: light; background: transparent; color: #1a1a1a; }
html[data-mail="plain"][data-mode="dark"] { color-scheme: dark; color: #e8e8e8; }
html[data-mail="plain"] body { line-height: 1.6; }
html[data-mail="plain"] a { color: #2563eb; }
html[data-mail="plain"][data-mode="dark"] a { color: #8ab4f8; }
html[data-mail="plain"] p { margin: 0 0 0.5em; }
/* An empty paragraph is a blank line the writer typed; without a line box it collapses to nothing. */
html[data-mail="plain"] p:empty::before { content: "\\200b"; }
html[data-mail="plain"] :is(h1, h2, h3) { margin: 8px 0 4px; }
html[data-mail="plain"] :is(ul, ol) { padding-inline-start: 20px; margin: 4px 0; }
html[data-mail="plain"] table { border-collapse: collapse; }
html[data-mail="plain"] blockquote { border-inline-start: 3px solid #d1d5db; padding-inline-start: 1em; margin-inline: 0; color: #6b7280; }
html[data-mail="plain"][data-mode="dark"] blockquote { border-color: #4b5563; color: #a3a3a3; }
html[data-mail="plain"] pre { background: rgba(127, 127, 127, 0.12); padding: 12px; border-radius: 6px; font-size: 13px; white-space: pre-wrap; }
</style>
</head>
<body dir="${rtl ? "rtl" : "ltr"}"><div id="mail-root"${rootStyle ? ` style="${rootStyle.replaceAll("&", "&amp;").replaceAll('"', "&quot;")}"` : ""}>${html}</div></body>
</html>`;
}

const FIT_PROPERTIES = ["width", "min-width", "max-width", "box-sizing", "height", "white-space", "overflow-wrap", "zoom"] as const;

function restyle(element: HTMLElement, properties: Partial<Record<(typeof FIT_PROPERTIES)[number], string>>) {
	if (!element.hasAttribute("data-mail-fit")) element.setAttribute("data-mail-fit", element.getAttribute("style") ?? "");
	for (const [name, value] of Object.entries(properties)) element.style.setProperty(name, value, "important");
}

/** Undo the last fitting, so a wider frame gets the sender's own layout back. */
function unfit(root: HTMLElement) {
	for (const element of root.querySelectorAll<HTMLElement>("[data-mail-fit]")) {
		const original = element.getAttribute("data-mail-fit") ?? "";
		if (original) element.setAttribute("style", original);
		else element.removeAttribute("style");
		element.removeAttribute("data-mail-fit");
		element.removeAttribute("data-mail-zoomed");
	}
}

/** The smallest text an element holds, in px before any zoom. */
function smallestText(element: Element): number {
	let smallest = Infinity;
	const view = element.ownerDocument.defaultView!;
	const walker = element.ownerDocument.createTreeWalker(element, NodeFilter.SHOW_TEXT);
	for (let node = walker.nextNode(); node; node = walker.nextNode()) {
		// Text that is never drawn (a hidden preheader) sets no floor.
		if (!node.nodeValue?.trim() || !node.parentElement?.getClientRects().length) continue;
		const size = parseFloat(view.getComputedStyle(node.parentElement).fontSize);
		if (size > 0) smallest = Math.min(smallest, size);
	}
	return smallest;
}

const MIN_TEXT_PX = 9;

/**
 * Fits the mail to the frame's width, then returns the height it occupies. Wide tables, cells, blocks and pictures
 * first shrink to the width (most 600px designs are one column and reflow); only what still overflows is zoomed,
 * and never so far that its text drops under 9px.
 */
export function fitMail(doc: Document): number {
	const root = doc.getElementById("mail-root");
	if (!root) return 0;
	unfit(root);
	const view = doc.defaultView!;
	const width = root.clientWidth;
	const edge = root.getBoundingClientRect();
	// scrollWidth only counts the side the text runs towards, so a left-to-right table in right-to-left mail would hide; look at the boxes too.
	// What the sender clips, scrolls or positions themselves is theirs.
	const spills = (element: HTMLElement, box: DOMRect) => {
		if (!box.width || (box.right <= edge.right + 1 && box.left >= edge.left - 1)) return false;
		const position = view.getComputedStyle(element).position;
		if (position === "absolute" || position === "fixed") return false;
		for (let parent = element.parentElement; parent && parent !== root; parent = parent.parentElement) {
			// A table grows to its content whatever its overflow says, so only other boxes clip.
			const css = view.getComputedStyle(parent);
			if (css.overflowX !== "visible" && !css.display.includes("table")) return false;
		}
		return true;
	};
	// Lines the sender kept whole wrap: code keeps its spaces, a nowrap cell breaks at words.
	const wrapping = (element: HTMLElement) => {
		const whiteSpace = view.getComputedStyle(element).whiteSpace;
		return whiteSpace.startsWith("pre") ? { "white-space": "break-spaces" } : whiteSpace === "nowrap" ? { "white-space": "normal" } : {};
	};
	const overflows = () =>
		root.scrollWidth > width + 1 || [...root.querySelectorAll<HTMLElement>("*")].some((element) => spills(element, element.getBoundingClientRect()));
	if (overflows()) {
		for (let pass = 0; pass < 3 && overflows(); pass++) {
			for (const element of root.querySelectorAll<HTMLElement>("*")) {
				if (!spills(element, element.getBoundingClientRect())) {
					// A box that fits but whose words run out of it: code lines and long links wrap.
					if (element.scrollWidth > element.clientWidth + 1 && view.getComputedStyle(element).overflowX === "visible") {
						restyle(element, { "overflow-wrap": "anywhere", ...wrapping(element) });
					}
					continue;
				}
				const tag = element.tagName;
				if (tag === "IMG") restyle(element, { "max-width": "100%", height: "auto" });
				else if (tag === "TABLE") {
					const css = view.getComputedStyle(element);
					// A sender's margins stay; auto ones resolve below zero on a box wider than its parent and add nothing.
					const full = `calc(100% - ${Math.max(0, parseFloat(css.marginLeft)) + Math.max(0, parseFloat(css.marginRight))}px)`;
					restyle(element, { width: full, "min-width": "0", "max-width": full });
				}
				else restyle(element, { width: "auto", "min-width": "0", "max-width": "100%", "box-sizing": "border-box", "overflow-wrap": "anywhere", ...wrapping(element) });
			}
			// A picture in an auto-sized cell keeps the cell at its full width; let it shrink with the cell.
			for (const image of root.querySelectorAll<HTMLElement>("img")) {
				if (image.getBoundingClientRect().width > width / 2) restyle(image, { "max-width": "100%", height: "auto" });
			}
		}
		// What still does not fit is scaled down into the room it has, outermost box first: inside the nearest box that
		// fits, less the padding of the boxes in between, which shrink with it.
		const room = (element: HTMLElement, box: DOMRect) => {
			let start = 0;
			let end = 0;
			for (let parent = element.parentElement; parent && parent !== root; parent = parent.parentElement) {
				const css = view.getComputedStyle(parent);
				start += parseFloat(css.paddingLeft) + parseFloat(css.borderLeftWidth);
				end += parseFloat(css.paddingRight) + parseFloat(css.borderRightWidth);
				const outer = parent.getBoundingClientRect();
				if (outer.right <= edge.right + 1 && outer.left >= edge.left - 1) return Math.min(box.right, outer.right - end) - Math.max(box.left, outer.left + start);
			}
			return Math.min(box.right, edge.right - end) - Math.max(box.left, edge.left + start);
		};
		for (let pass = 0; pass < 2 && overflows(); pass++) {
			for (const element of root.querySelectorAll<HTMLElement>("*")) {
				const box = element.getBoundingClientRect();
				// An inline box does not scale the same in every engine; what it holds does.
				if (element.parentElement?.closest("[data-mail-zoomed]") || !spills(element, box) || view.getComputedStyle(element).display === "inline") continue;
				const zoom = parseFloat(element.style.zoom) || 1;
				const scale = Math.max((zoom * room(element, box)) / box.width, (MIN_TEXT_PX + 0.01) / smallestText(element));
				if (scale >= zoom) continue;
				restyle(element, { zoom: String(scale) });
				element.setAttribute("data-mail-zoomed", "");
			}
		}
	}
	return Math.ceil(root.getBoundingClientRect().top + root.scrollHeight);
}

/** Lets the pictures load, once the frame has its first height. */
export function showImages(doc: Document) {
	for (const name of PICTURE_ATTRIBUTES) {
		for (const element of doc.querySelectorAll(`[data-mail-${name}]`)) {
			element.setAttribute(name, element.getAttribute(`data-mail-${name}`)!);
			element.removeAttribute(`data-mail-${name}`);
		}
	}
}

/**
 * A picture that could not be had gives way to the sender's own words for it (its alt text), or to nothing, instead of
 * an empty box. Returns how many pictures failed.
 */
export function replaceMissingPictures(doc: Document): number {
	for (const image of doc.images) {
		if (!image.complete || image.naturalWidth || !image.currentSrc || image.currentSrc.startsWith("data:") || image.hasAttribute("data-mail-missing")) continue;
		image.setAttribute("data-mail-missing", "");
		if (image.alt.trim()) image.before(image.alt.trim());
	}
	return doc.querySelectorAll("img[data-mail-missing]").length;
}

export function setMailMode(doc: Document, mode: string | undefined) {
	if (mode) doc.documentElement.dataset.mode = mode;
}

export function showQuotedText(doc: Document, open: boolean) {
	doc.documentElement.toggleAttribute("data-quotes-open", open);
	if (doc.documentElement.hasAttribute("data-quoted-design")) doc.documentElement.dataset.mail = open ? "designed" : "plain";
}
