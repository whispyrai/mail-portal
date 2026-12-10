// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import { Button } from "@cloudflare/kumo";
import DOMPurify from "dompurify";
import { useEffect, useMemo, useRef, useState } from "react";
import {
	isExpectedInlineImageBlob,
	normalizeInlineContentId,
	planReferencedInlineImages,
	type PlannedInlineImage,
} from "~/lib/email-inline-images";
import { isPlainTextBody, linkPieces, plainTextToHtml, withoutViewportHeights } from "~/lib/mail-body";
import api from "~/services/api";
import { attachmentsApi } from "~/services/attachments-api";
import AttachmentPreviewDialog from "~/components/attachments/AttachmentPreviewDialog";
import type { Attachment } from "~/types";
import type { MessageViewerReport } from "../../shared/message-viewer-diagnostics.ts";

interface EmailIframeProps {
	messageId: string;
	body: string;
	mailboxId?: string;
	/** Reported with the render diagnostics only. */
	folderId?: string | null;
	bodyExternal?: boolean;
	inlineAttachments?: Attachment[];
	/** Mail this mailbox wrote: its images are ours, so they show without asking. */
	ownMail?: boolean;
	/** The reader clicked or typed inside this message. */
	onActivate?: () => void;
	/** Suspected or reported phishing: the body shows without working links. */
	linksOff?: boolean;
}

// Past the first paint and any late image, so a "settled" report states the final outcome. A reader who leaves
// sooner still gets a "left" report once the frame had time to load, which keeps instant rerenders out of the logs.
const MESSAGE_VIEWER_REPORT_MS = 3_000;
const LEFT_REPORT_AFTER_MS = 700;
const INLINE_IMAGE_DOWNLOAD_CONCURRENCY = 4;
const MISSING_IMAGE = "Image could not be loaded";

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

type PreparedBody = {
	html: string;
	textLength: number;
	/** The message's direction, from its first letters. A line's own dir doesn't hide them, as it would from dir="auto". */
	rtl: boolean;
	hasImages: boolean;
	plannedImages: PlannedInlineImage[];
	/** cid references with no attachment behind them: they can only ever be missing. */
};

const LINK_HINT = /https?:\/\/|www\.|@/i;
const OWN_DIRECTION_BLOCKS = "p, div, li, h1, h2, h3, h4, h5, h6, blockquote, pre, dd, dt, td, th";

function linkifyTextNodes(root: DocumentFragment) {
	const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
	const targets: Text[] = [];
	for (let node = walker.nextNode(); node; node = walker.nextNode()) {
		if (LINK_HINT.test(node.nodeValue ?? "") && !node.parentElement?.closest("a, style, title, textarea")) {
			targets.push(node as Text);
		}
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

/**
 * The message as the frame will show it. Images are stripped outright until the reader asks for them, embedded
 * (cid) and data: images included, so "blocked" never leaks a picture or a tracking request.
 */
function prepareBody(body: string, imagesAllowed: boolean, inlineAttachments: Attachment[] | undefined, linksOff: boolean): PreparedBody {
	ensureLinkTargetHook();
	const source = isPlainTextBody(body) ? plainTextToHtml(body) : body;
	// The sender's <style> blocks stay: mail is laid out by them, and FORCE_BODY keeps the ones in <head>.
	const template = document.createElement("template");
	template.innerHTML = DOMPurify.sanitize(source, {
		USE_PROFILES: { html: true },
		ADD_ATTR: ["target"],
		FORBID_ATTR: ["data-mail-cid", "data-attachment-id", "data-remote-image-drawn", "data-remote-image-blocked"],
		// A sender's web font or stylesheet never loads in the frame (its policy forbids it): asking would only log errors.
		FORBID_TAGS: ["link"],
		FORCE_BODY: true,
	});
	const content = template.content;
	// A quote escaped twice by the mail that carried it ("&lt;name@site&gt;" on screen) reads as the punctuation it was.
	const texts = document.createTreeWalker(content, NodeFilter.SHOW_TEXT);
	for (let node = texts.nextNode(); node; node = texts.nextNode()) {
		if (node.nodeValue?.includes("&")) node.nodeValue = node.nodeValue.replace(/&(lt|gt|amp|quot|#39|nbsp);/g, (_, name: string) => ({ lt: "<", gt: ">", amp: "&", quot: "\"", "#39": "'", nbsp: " " })[name]!);
	}

	// A frame sized to its content has the content as its viewport; a 100vh box would pin it screen-tall.
	// The body always sits on a white sheet, so a sender's dark-mode rules (pale text) never apply and light ones always do.
	for (const style of content.querySelectorAll("style")) {
		style.textContent = withoutViewportHeights(style.textContent ?? "").replace(/@import[^;]*;/gi, "").replace(/prefers-color-scheme\s*:\s*(dark|light)/gi,
			(_, scheme: string) => (scheme.toLowerCase() === "dark" ? "max-width: -1px" : "min-width: 0px"));
	}
	for (const element of content.querySelectorAll("[style]")) {
		element.setAttribute("style", withoutViewportHeights(element.getAttribute("style") ?? ""));
	}
	// Suspected phishing: its links go nowhere, so no click can take the reader to the sender's page.
	if (linksOff) {
		for (const link of content.querySelectorAll("a[href], area[href]")) {
			link.removeAttribute("href");
			link.setAttribute("style", `${link.getAttribute("style") ?? ""};color:inherit!important;text-decoration:none!important;cursor:text!important`);
		}
	} else {
		linkifyTextNodes(content);
	}
	// A link with no words (a tracker's hidden link, or one around an image not loaded) would underline a space: a stray dot.
	for (const link of content.querySelectorAll<HTMLElement>("a")) if (!link.textContent?.trim()) link.style.setProperty("text-decoration", "none", "important");

	let hasImages = content.querySelector("[background]") !== null ||
		[...content.querySelectorAll("style, [style]")].some((element) =>
			/url\(/i.test(element.tagName === "STYLE" ? element.textContent ?? "" : element.getAttribute("style") ?? ""));
	const referencedCids: string[] = [];
	for (const image of content.querySelectorAll("img")) {
		const src = image.getAttribute("src")?.trim() ?? "";
		if (src || image.hasAttribute("srcset")) hasImages = true;
		if (!imagesAllowed) {
			image.removeAttribute("src");
			image.removeAttribute("srcset");
			continue;
		}
		const cid = /^cid:/i.test(src) ? normalizeInlineContentId(src) : null;
		if (cid) {
			referencedCids.push(cid);
			image.removeAttribute("src");
			image.removeAttribute("srcset");
			for (const source of image.closest("picture")?.querySelectorAll("source") ?? []) source.removeAttribute("srcset");
			image.setAttribute("data-mail-cid", cid);
		} else if (src && !/^(?:https:\/\/|data:image\/)/i.test(src)) {
			image.removeAttribute("src");
		}
	}
	for (const element of content.querySelectorAll("[srcset]")) {
		const srcset = element.getAttribute("srcset") ?? "";
		if (!imagesAllowed || !/^https:\/\//i.test(srcset.trim()) || /,\s*(?!https:\/\/)[^\s,]/i.test(srcset)) element.removeAttribute("srcset");
	}
	if (!imagesAllowed) {
		for (const element of content.querySelectorAll("[background]")) element.removeAttribute("background");
	}

	const readable = content.cloneNode(true) as DocumentFragment;
	for (const style of readable.querySelectorAll("style")) style.remove();
	const rtl = /^[^A-Za-z\u00C0-\u024F\u0590-\u08FF]*[\u0590-\u08FF]/.test(readable.textContent ?? "");
	// A paragraph written the other way round from the message (Arabic in English mail, English in Arabic) aligns to its
	// own start, line by line, unless the sender aligned it.
	const otherWay = rtl ? /[A-Za-z]/ : /[\u0590-\u08FF]/;
	const lines = document.createTreeWalker(content, NodeFilter.SHOW_TEXT);
	for (let node = lines.nextNode(); node; node = lines.nextNode()) {
		if (!otherWay.test(node.nodeValue ?? "")) continue;
		const block = node.parentElement?.closest(OWN_DIRECTION_BLOCKS);
		if (block && !block.hasAttribute("dir") && !block.closest("[align], [style*='text-align' i], center")) block.setAttribute("data-own-align", "");
	}
	const plannedImages = planReferencedInlineImages(referencedCids, inlineAttachments);
	return {
		html: template.innerHTML,
		textLength: readable.textContent?.trim().length ?? 0,
		rtl,
		hasImages,
		plannedImages,
	};
}

function frameDocument({ html, rtl }: PreparedBody, imagesAllowed: boolean): string {
	// No script runs in this document: the sandbox withholds allow-scripts, and the policy says so again.
	const policy = `default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src ${imagesAllowed ? "data: blob: https:" : "'none'"}`;
	return `<!DOCTYPE html>
<html>
<head>
<base target="_blank">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<style>
* { box-sizing: border-box; }
html { background: #ffffff; color-scheme: light; overflow: hidden; }
body {
	font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Noto Sans Arabic", sans-serif;
	font-size: 14px;
	line-height: 1.6;
	color: #1a1a1a;
	background: #ffffff;
	margin: 0;
	padding: 0;
	overflow-wrap: break-word;
}
#mail-root { display: flow-root; }
/* Each paragraph takes its direction from its own first words, so an English signature under Arabic text, or an
   Arabic line in an English thread, reads the right way. A sender's explicit dir still wins. */
:where(p, div, li, h1, h2, h3, h4, h5, h6, blockquote, td, th, pre, dd, dt):not([dir]) { unicode-bidi: plaintext; }
/* ...and lines up with the message around it, so a signature sits on the same side as the paragraphs above it,
   except a paragraph written the other way round, whose lines each align to their own start (Arabic right).
   Zero specificity: any alignment the sender styled wins. */
:where(p, div, li, h1, h2, h3, h4, h5, h6, blockquote, pre, dd, dt):where(:not([dir])):where(:not([align])) { text-align: -webkit-match-parent; text-align: match-parent; }
:where(#mail-root, [data-own-align]) { text-align: start; }
[style*="position: fixed"], [style*="position:fixed"], [style*="position: absolute"], [style*="position:absolute"] {
	position: relative !important;
}
a { color: #2563eb; }
img { max-width: 100%; height: auto; }
img:not([src]):not([srcset]):not([data-remote-image-drawn]) { display: none !important; }
img[data-attachment-id] { cursor: zoom-in; }
.mail-image-missing {
	display: inline-block;
	padding: 2px 8px;
	border: 1px dashed #d1d5db;
	border-radius: 4px;
	color: #6b7280;
	font-size: 12px;
}
blockquote {
	border-inline-start: 3px solid #d1d5db;
	padding-inline-start: 1em;
	margin-inline: 0;
	color: #6b7280;
}
pre { background: #f3f4f6; padding: 12px; border-radius: 6px; overflow-x: auto; font-size: 13px; white-space: pre-wrap; }
table { border-collapse: collapse; max-width: 100%; }
p { margin: 0 0 0.5em; }
/* An empty paragraph is a blank line the writer typed; without a line box it collapses to nothing. */
p:empty::before { content: "\\200b"; }
h1, h2, h3 { margin: 8px 0 4px; }
ul, ol { padding-inline-start: 20px; margin: 4px 0; }
</style>
</head>
<body dir="${rtl ? "rtl" : "ltr"}"><div id="mail-root">${html}</div></body>
</html>`;
}

async function downloadInlineImages(
	planned: readonly PlannedInlineImage[],
	mailboxId: string,
	messageId: string,
	signal: AbortSignal,
): Promise<Map<string, Blob>> {
	const blobs = new Map<string, Blob>();
	let next = 0;
	async function worker() {
		while (!signal.aborted && next < planned.length) {
			const image = planned[next++]!;
			try {
				const blob = await attachmentsApi.getAttachment(mailboxId, messageId, image.attachmentId, { signal });
				if (isExpectedInlineImageBlob(image, blob)) blobs.set(image.cid, blob);
			} catch {
				// The image shows as missing; the message itself is unaffected.
			}
		}
	}
	await Promise.all(Array.from({ length: Math.min(INLINE_IMAGE_DOWNLOAD_CONCURRENCY, planned.length) }, worker));
	return blobs;
}

/** Puts a note where a picture failed to load; true when the reader would have seen it (not a one-pixel tracker). */
function markMissing(image: HTMLImageElement): boolean {
	const width = Number(image.getAttribute("width"));
	const height = Number(image.getAttribute("height"));
	if ((width > 0 && width <= 2) || (height > 0 && height <= 2)) {
		image.remove();
		return false;
	}
	const note = image.ownerDocument.createElement("span");
	note.className = "mail-image-missing";
	note.textContent = MISSING_IMAGE;
	image.replaceWith(note);
	return true;
}

function revealPictureSource(image: HTMLImageElement) {
	if (image.parentElement?.tagName !== "PICTURE" || image.hasAttribute("src") || image.hasAttribute("srcset")) return;
	image.toggleAttribute("data-remote-image-drawn", image.complete && image.naturalWidth > 0);
}

/**
 * Renders a message body in a sandboxed frame that runs no script.
 *
 * Security model:
 * - DOMPurify sanitises the HTML; the sandbox withholds `allow-scripts` and the document's policy allows no script,
 *   so nothing the sender wrote can execute even if sanitising missed it.
 * - `allow-same-origin` lets the page measure and wire the document directly. Without scripts that grants the
 *   sender nothing; it replaces the old in-frame script and postMessage bridge, whose cross-origin frame was the
 *   one that sometimes never drew in desktop Chrome.
 * - Images load only after the reader asks, per message (`img-src 'none'` until then).
 * - `allow-popups-to-escape-sandbox` lets a clicked link open as a normal tab.
 */
/** Each body's last measured height, so a conversation opened again draws at full height instead of growing into it. */
const measuredHeights = new Map<string, number>();

export default function EmailIframe({
	messageId,
	body,
	mailboxId,
	folderId,
	bodyExternal,
	inlineAttachments,
	ownMail = false,
	onActivate,
	linksOff = false,
}: EmailIframeProps) {
	const iframeRef = useRef<HTMLIFrameElement>(null);
	const [height, setHeight] = useState(() => measuredHeights.get(messageId) ?? 0);
	const [imagesForMessageId, setImagesForMessageId] = useState<string | null>(null);
	// Pictures the sender's servers did not deliver once allowed: the banner says so rather than "showing".
	const [missingImages, setMissingImages] = useState(0);
	const [previewingId, setPreviewingId] = useState<string | null>(null);
	const previewing = previewingId === null ? undefined : inlineAttachments?.find((attachment) => attachment.id === previewingId);
	const imagesAllowed = ownMail || imagesForMessageId === messageId;
	const onActivateRef = useRef(onActivate);
	onActivateRef.current = onActivate;

	const prepared = useMemo(
		() => (typeof document === "undefined" ? null : prepareBody(body, imagesAllowed, inlineAttachments, linksOff)),
		[body, imagesAllowed, inlineAttachments, linksOff],
	);
	const srcDoc = useMemo(() => (prepared ? frameDocument(prepared, imagesAllowed) : undefined), [prepared, imagesAllowed]);
	const nothingToShow = prepared !== null && prepared.textLength === 0 && !prepared.hasImages;

	useEffect(() => {
		const iframe = iframeRef.current;
		if (!iframe || !prepared) return;
		const controller = new AbortController();
		const startedAt = performance.now();
		let loadedAt: number | null = null;
		let reportedHeight: number | null = null;
		let detachFrame = () => {};
		const objectUrls: string[] = [];

		const attach = () => {
			const doc = iframe.contentDocument;
			const root = doc?.getElementById("mail-root");
			if (!doc || !root) return;
			detachFrame();
			loadedAt ??= performance.now();
			const frameController = new AbortController();
			const { signal } = frameController;

			// Most designed mail is a fixed 600px table, wider than a phone: scale it down to fit, the way mail apps do.
			const measure = () => {
				doc.body.style.zoom = "";
				const page = doc.documentElement;
				if (page.scrollWidth > page.clientWidth + 1) doc.body.style.zoom = String(page.clientWidth / page.scrollWidth);
				const next = Math.ceil(root.getBoundingClientRect().bottom);
				reportedHeight = next;
				measuredHeights.set(messageId, next);
				setHeight(next);
			};
			const resizeObserver = new ResizeObserver(measure);
			resizeObserver.observe(root);
			measure();

			// Keys pressed while reading reach the mail shortcuts as if pressed on the page.
			doc.addEventListener("keydown", (event) => {
				onActivateRef.current?.();
				const forwarded = new KeyboardEvent("keydown", {
					key: event.key,
					code: event.code,
					shiftKey: event.shiftKey,
					altKey: event.altKey,
					ctrlKey: event.ctrlKey,
					metaKey: event.metaKey,
					repeat: event.repeat,
					bubbles: true,
					cancelable: true,
				});
				iframe.dispatchEvent(forwarded);
				if (forwarded.defaultPrevented) event.preventDefault();
			}, { signal });
			doc.addEventListener("pointerdown", () => onActivateRef.current?.(), { signal });
			// A picture the message carries opens in the preview, unless it is a link.
			doc.addEventListener("click", (event) => {
				const image = (event.target as Element).closest("img[data-attachment-id]");
				if (!image || image.closest("a")) return;
				event.preventDefault();
				setPreviewingId(image.getAttribute("data-attachment-id"));
			}, { signal });

			setMissingImages(0);
			if (imagesAllowed) {
				doc.addEventListener("load", (event) => {
					const target = event.target as Element;
					if (target.tagName === "IMG") revealPictureSource(target as HTMLImageElement);
				}, { capture: true, signal });
				doc.addEventListener("error", (event) => {
					const target = event.target as Element;
					if (target.tagName === "IMG" && markMissing(target as HTMLImageElement)) setMissingImages((count) => count + 1);
				}, { capture: true, signal });
				for (const image of doc.images) {
					if (image.hasAttribute("data-mail-cid")) continue;
					revealPictureSource(image);
					if (image.complete && image.naturalWidth === 0 && image.getAttribute("src") && markMissing(image)) setMissingImages((count) => count + 1);
				}
				const cidImages = [...doc.querySelectorAll<HTMLImageElement>("img[data-mail-cid]")];
				const fill = (blobs: Map<string, Blob>) => {
					for (const image of cidImages) {
						const cid = image.getAttribute("data-mail-cid") ?? "";
						const blob = blobs.get(cid);
						if (!blob) {
							if (markMissing(image)) setMissingImages((count) => count + 1);
							continue;
						}
						const url = URL.createObjectURL(blob);
						objectUrls.push(url);
						image.removeAttribute("data-mail-cid");
						image.setAttribute("data-attachment-id", prepared.plannedImages.find((planned) => planned.cid === cid)!.attachmentId);
						image.src = url;
					}
				};
				if (mailboxId && prepared.plannedImages.length > 0) {
					void downloadInlineImages(prepared.plannedImages, mailboxId, messageId, controller.signal).then((blobs) => {
						if (!signal.aborted) fill(blobs);
					});
				} else if (cidImages.length > 0) {
					fill(new Map());
				}
			}

			detachFrame = () => {
				frameController.abort();
				resizeObserver.disconnect();
			};
		};

		iframe.addEventListener("load", attach, { signal: controller.signal });
		if (iframe.contentDocument?.readyState === "complete") attach();

		// One content-free report per render, so a body that stays blank on one laptop shows up in the logs.
		let reportSent = false;
		const sendReport = (trigger: MessageViewerReport["trigger"]) => {
			if (reportSent || !mailboxId) return;
			reportSent = true;
			const frameTextLength = iframe.contentDocument?.getElementById("mail-root")
				? (iframe.contentDocument.body.innerText ?? "").trim().length
				: null;
			const displayed = iframe.getClientRects().length > 0;
			api.reportMessageViewer(mailboxId, {
				messageId,
				folderId: folderId ?? null,
				bodyExternal: bodyExternal ?? false,
				outcome: frameTextLength === null
					? "never_reported"
					: prepared.textLength > 0 && frameTextLength === 0 && displayed
						? "blank"
						: "rendered",
				trigger,
				elapsedMs: Math.round(performance.now() - startedAt),
				retries: 0,
				firstReportMs: loadedAt === null ? null : Math.round(loadedAt - startedAt),
				reportedHeight,
				frameTextLength,
				bodyLength: body.length,
				sanitizedLength: prepared.html.length,
				sanitizedTextLength: prepared.textLength,
				frameClientWidth: iframe.clientWidth,
				frameClientHeight: iframe.clientHeight,
				frameDisplayed: displayed,
				remoteImagesBlocked: prepared.hasImages && !imagesAllowed,
				inlineImageCount: prepared.plannedImages.length,
				documentVisibility: document.visibilityState,
				viewportWidth: window.innerWidth,
				viewportHeight: window.innerHeight,
				devicePixelRatio: window.devicePixelRatio,
				build: import.meta.url.slice(-200),
			});
		};
		const reportTimer = setTimeout(() => sendReport("settled"), MESSAGE_VIEWER_REPORT_MS);

		return () => {
			clearTimeout(reportTimer);
			if (performance.now() - startedAt >= LEFT_REPORT_AFTER_MS) sendReport("left");
			controller.abort();
			detachFrame();
			for (const url of objectUrls) URL.revokeObjectURL(url);
		};
	}, [prepared, imagesAllowed, body, bodyExternal, folderId, mailboxId, messageId]);

	return (
		<div className="w-full">
			{prepared?.hasImages && !ownMail && (
				<div className="mb-2 flex items-center justify-between gap-3 rounded-md bg-kumo-recessed px-3 py-1.5 text-xs text-kumo-subtle">
					<span>{!imagesAllowed ? "Images in this message load when you ask." : missingImages > 0 ? "Some images in this message could not be loaded." : "Images are showing for this message."}</span>
					<Button
						size="xs"
						variant="secondary"
						className="shrink-0"
						onClick={() => setImagesForMessageId(imagesAllowed ? null : messageId)}
					>
						{imagesAllowed ? "Hide images" : "Load images"}
					</Button>
				</div>
			)}
			{nothingToShow && <p className="py-2 text-sm text-kumo-subtle">This email has no text.</p>}
			{srcDoc !== undefined && (
				<iframe
					key={`${messageId}:${imagesAllowed}`}
					ref={iframeRef}
					srcDoc={srcDoc}
					// The white sheet's margin is drawn outside the frame, so the frame keeps that room clear.
					className={nothingToShow ? "hidden" : "my-2.5 block w-full border-0"}
					style={{ height: `${height}px` }}
					sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"
					aria-label="Email content"
				/>
			)}
			{mailboxId && (
				<AttachmentPreviewDialog
					mailboxId={mailboxId}
					attachment={previewing ? { ...previewing, emailId: messageId } : null}
					onClose={() => setPreviewingId(null)}
				/>
			)}
		</div>
	);
}
