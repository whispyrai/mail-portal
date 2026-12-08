import { attachmentsApi } from "~/services/attachments-api";
// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import { Button } from "@cloudflare/kumo";
import DOMPurify from "dompurify";
import { useEffect, useRef, useState } from "react";
import {
	isExpectedInlineImageBlob,
	normalizeInlineContentId,
	planReferencedInlineImages,
	type PlannedInlineImage,
} from "~/lib/email-inline-images";
import api from "~/services/api";
import type { Attachment } from "~/types";
import type { MessageViewerReport } from "../../shared/message-viewer-diagnostics.ts";

// Force every link in rendered email HTML to open in a new tab. Email anchors
// usually carry no `target`, so inside the sandboxed iframe a click would
// navigate the iframe's own browsing context — replacing the email with the
// linked page. Stamp target + rel on every <a> so links escape the iframe.
// Registered once (module-scoped flag) and only on the client, since the hook
// touches the DOM.
let linkTargetHookRegistered = false;
function ensureLinkTargetHook() {
	if (linkTargetHookRegistered) return;
	linkTargetHookRegistered = true;
	DOMPurify.addHook("afterSanitizeAttributes", (node) => {
		if (node.nodeName === "A") {
			node.setAttribute("target", "_blank");
			node.setAttribute("rel", "noopener noreferrer");
		}
	});
}

interface EmailIframeProps {
	messageId: string;
	body: string;
	mailboxId?: string;
	/** Reported with the render diagnostics only. */
	folderId?: string | null;
	bodyExternal?: boolean;
	inlineAttachments?: Attachment[];
	/** When true, iframe auto-sizes to content height instead of filling parent */
	autoSize?: boolean;
}

type InlineImagePayload = {
	cid: string;
	blob: Blob;
};

const INLINE_IMAGE_DOWNLOAD_CONCURRENCY = 4;
// A fresh `srcdoc` assignment can be dropped while the previous document is
// still settling, which would leave the empty placeholder on screen with the
// real body loaded nowhere. When the frame has not reported in by this long,
// re-apply the document (the empty-string reset forces the navigation) until
// it does, so a swallowed navigation heals itself instead of blanking mail.
const FRAME_LOAD_RETRY_MS = 700;
const FRAME_LOAD_MAX_RETRIES = 4;
// Past the whole retry ladder, so a "settled" report states the final outcome.
// A reader who leaves sooner still gets a "left" report once the first retry
// could have run, which keeps instant rerenders out of the logs.
const MESSAGE_VIEWER_REPORT_MS = 5_000;
const VIEWPORT_SIZED_PROPERTIES = [
	"height",
	"max-height",
	"min-height",
	"block-size",
	"max-block-size",
	"min-block-size",
];
const VIEWPORT_UNIT = /\d(?:[dsl]?v(?:h|w|b|i|min|max))\b/i;
const EMPTY_EMAIL_IFRAME_DOCUMENT = `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none';">
</head>
<body></body>
</html>`;

function sourceSetContainsCid(value: string): boolean {
	return /(?:^|,)\s*cid:/i.test(value);
}

function sourceSetContainsRemoteImage(value: string): boolean {
	return /(?:^|,)\s*(?:https?:)?\/\//i.test(value);
}

const DRAWABLE_IMAGE_TYPES: ReadonlySet<string> = new Set([
	"image/apng",
	"image/avif",
	"image/gif",
	"image/jpeg",
	"image/png",
	"image/svg+xml",
	"image/webp",
]);

/**
 * Whether a `<picture>` source the reader opted into could actually be the
 * candidate the browser picks. One the picture can never select - a `media`
 * query that does not match, or a format with no decoder - draws nothing, so
 * treating it as proof the image renders would clear the `<img>`'s blocked mark
 * and reveal an empty alt box instead of a picture. Fails closed.
 *
 * ponytail: matched against the parent window, not the srcdoc frame, so a
 * width-based query is judged at the wrong viewport. `prefers-color-scheme`
 * (the realistic case) is identical in both. Evaluate inside the frame if a
 * width-conditional source ever matters.
 */
function sourceCanDraw(source: Element): boolean {
	const media = source.getAttribute("media")?.trim();
	if (media) {
		try {
			if (!window.matchMedia(media).matches) return false;
		} catch {
			return false;
		}
	}
	const type = source.getAttribute("type")?.trim().toLowerCase();
	return !type || DRAWABLE_IMAGE_TYPES.has(type);
}

/**
 * How the srcdoc document can treat an `<img src>`:
 * - `null` — nothing to do. `cid:` is served over the inline-image bridge,
 *   `data:`/`blob:` are already allowed by the CSP in both states.
 * - `"loadable"` — a remote source the opt-in CSP (`img-src data: blob: https:`)
 *   can actually fetch. Blocked until the reader opts in, then restored.
 * - `"unloadable"` — a source that can never render, whatever the reader picks.
 *   `http:` fails on the https-only opt-in CSP and on mixed content; a relative
 *   src resolves against the portal origin rather than the sender's site, so it
 *   can only 404. Both are stripped and hidden in BOTH states, otherwise they
 *   render as broken-image glyphs that opting in never fixes.
 */
function classifyImageSource(source: string): "loadable" | "unloadable" | null {
	if (!source || /^(?:cid|data|blob):/i.test(source)) return null;
	// Protocol-relative resolves against the https portal, so it is fetchable.
	if (/^https:\/\//i.test(source) || source.startsWith("//")) return "loadable";
	return "unloadable";
}

async function downloadInlineImages(
	plannedImages: readonly PlannedInlineImage[],
	mailboxId: string,
	messageId: string,
	signal: AbortSignal,
): Promise<InlineImagePayload[]> {
	const results: Array<InlineImagePayload | null> = Array.from(
		{ length: plannedImages.length },
		() => null,
	);
	let nextIndex = 0;
	async function worker() {
		while (!signal.aborted) {
			const index = nextIndex;
			nextIndex += 1;
			const planned = plannedImages[index];
			if (!planned) return;
			try {
				const blob = await attachmentsApi.getAttachment(
					mailboxId,
					messageId,
					planned.attachmentId,
					{ signal },
				);
				if (!signal.aborted && isExpectedInlineImageBlob(planned, blob)) {
					results[index] = { cid: planned.cid, blob };
				}
			} catch {
				// A failed inline image stays broken without affecting the message body.
			}
		}
	}
	await Promise.all(
		Array.from(
			{ length: Math.min(INLINE_IMAGE_DOWNLOAD_CONCURRENCY, plannedImages.length) },
			() => worker(),
		),
	);
	return results.filter((result): result is InlineImagePayload => result !== null);
}

function iframeBridgeScript(
	nonce: string,
	plannedImages: readonly PlannedInlineImage[],
): string {
	const expectedManifest = plannedImages.map((planned) => ({
		cid: planned.cid,
		mimeType: planned.expectedMimeType,
		size: planned.expectedSize,
	}));
	return `<script>
(function () {
	"use strict";
	var nonce = ${JSON.stringify(nonce)};
	var expectedManifest = ${JSON.stringify(expectedManifest)};
	var maximumImageCount = 32;
	var maximumAggregateBytes = 25 * 1024 * 1024;
	var activeObjectUrls = [];
	var inlineImageTargets = new Map();
	var payloadAccepted = false;
	var allowedMimeTypes = new Set(["image/avif", "image/gif", "image/jpeg", "image/png", "image/webp"]);
	function normalizeCid(value) {
		if (typeof value !== "string" || value.length > 512) return null;
		var normalized = value.trim();
		if (/^cid:/i.test(normalized)) normalized = normalized.slice(4).trim();
		if (normalized.startsWith("<") && normalized.endsWith(">")) {
			normalized = normalized.slice(1, -1).trim();
		}
		if (!normalized || new TextEncoder().encode(normalized).byteLength > 512 || /[\\u0000-\\u0020\\u007f<>]/.test(normalized)) return null;
		normalized = normalized.normalize("NFC").toLowerCase();
		return normalized.length <= 512 && new TextEncoder().encode(normalized).byteLength <= 512 ? normalized : null;
	}
	var manifestByCid = new Map();
	var manifestBytes = 0;
	var manifestValid = Array.isArray(expectedManifest) && expectedManifest.length <= maximumImageCount;
	if (manifestValid) {
		for (var manifestIndex = 0; manifestIndex < expectedManifest.length; manifestIndex += 1) {
			var expected = expectedManifest[manifestIndex];
			var expectedCid = expected && normalizeCid(expected.cid);
			var expectedMimeType = expected && typeof expected.mimeType === "string" ? expected.mimeType.trim().toLowerCase() : "";
			var expectedSize = expected && expected.size;
			if (!expectedCid || expectedCid !== expected.cid || !allowedMimeTypes.has(expectedMimeType) ||
				!Number.isSafeInteger(expectedSize) || expectedSize <= 0 || expectedSize > maximumAggregateBytes ||
				manifestByCid.has(expectedCid) || manifestBytes + expectedSize > maximumAggregateBytes) {
				manifestValid = false;
				break;
			}
			manifestByCid.set(expectedCid, { mimeType: expectedMimeType, size: expectedSize });
			manifestBytes += expectedSize;
		}
	}
	if (!manifestValid) manifestByCid.clear();
	function bodyLaidOut() {
		return document.body.getClientRects().length > 0;
	}
	// Most mail is a fixed-width table (600px is the norm), wider than a phone,
	// and the body clips its overflow. Scale the body down until it fits, the
	// way native mail apps do, so no line runs off the right edge. Returns the
	// scale, because the body measures its own scrollHeight unscaled.
	function fitWidth() {
		var root = document.documentElement;
		document.body.style.zoom = "";
		if (root.scrollWidth <= root.clientWidth) return 1;
		var zoom = root.clientWidth / root.scrollWidth;
		document.body.style.zoom = String(zoom);
		return zoom;
	}
	function reportHeight() {
		var zoom = fitWidth();
		var height = Math.max(
			document.body.scrollHeight * zoom,
			document.documentElement.scrollHeight
		);
		if (height > 0) parent.postMessage({ __emailIframeHeight: true, nonce: nonce, height: height, laidOut: bodyLaidOut() }, "*");
	}
	function revokeObjectUrls() {
		for (var index = 0; index < activeObjectUrls.length; index += 1) {
			URL.revokeObjectURL(activeObjectUrls[index]);
		}
		activeObjectUrls = [];
	}
	function matchingImages(cid) {
		var known = inlineImageTargets.get(cid) || [];
		known = known.filter(function (image) { return image.isConnected; });
		if (known.length > 0) return known;
		var matches = [];
		for (var imageIndex = 0; imageIndex < document.images.length; imageIndex += 1) {
			var image = document.images[imageIndex];
			if (normalizeCid(image.getAttribute("data-email-inline-cid") || image.getAttribute("src") || "") === cid) {
				matches.push(image);
			}
		}
		return matches;
	}
	window.addEventListener("message", function (event) {
		if (event.source !== parent) return;
		var data = event.data;
		if (payloadAccepted || !manifestValid || !data || typeof data !== "object" || data.__emailIframeInlineImages !== true || data.nonce !== nonce || !Array.isArray(data.images) || data.images.length > maximumImageCount) return;
		var preparedImages = [];
		var seenCids = new Set();
		var payloadBytes = 0;
		for (var payloadIndex = 0; payloadIndex < data.images.length; payloadIndex += 1) {
			var payload = data.images[payloadIndex];
			if (!payload || typeof payload !== "object" || !(payload.blob instanceof Blob)) return;
			var cid = normalizeCid(payload.cid);
			var mimeType = payload.blob.type.split(";", 1)[0].trim().toLowerCase();
			var expectedPayload = cid && manifestByCid.get(cid);
			if (!cid || seenCids.has(cid) || !expectedPayload || mimeType !== expectedPayload.mimeType ||
				payload.blob.size !== expectedPayload.size || payloadBytes + payload.blob.size > maximumAggregateBytes) return;
			var matches = matchingImages(cid);
			if (matches.length === 0) return;
			seenCids.add(cid);
			payloadBytes += payload.blob.size;
			preparedImages.push({ blob: payload.blob, cid: cid, matches: matches });
		}
		payloadAccepted = true;
		revokeObjectUrls();
		for (var preparedIndex = 0; preparedIndex < preparedImages.length; preparedIndex += 1) {
			var prepared = preparedImages[preparedIndex];
			var objectUrl = URL.createObjectURL(prepared.blob);
			activeObjectUrls.push(objectUrl);
			inlineImageTargets.set(prepared.cid, prepared.matches);
			for (var matchIndex = 0; matchIndex < prepared.matches.length; matchIndex += 1) {
				prepared.matches[matchIndex].removeAttribute("data-email-inline-cid");
				prepared.matches[matchIndex].addEventListener("load", reportHeight, { once: true });
				prepared.matches[matchIndex].addEventListener("error", reportHeight, { once: true });
				prepared.matches[matchIndex].src = objectUrl;
			}
		}
		reportHeight();
	});
	window.addEventListener("pagehide", revokeObjectUrls, { once: true });
	window.addEventListener("beforeunload", revokeObjectUrls, { once: true });
	// Remote images decode long after the document is parsed, and the parent
	// pins this frame's height while the body clips its own overflow — so a
	// height reported on a fixed schedule clips every image that arrives late.
	// Watch the document instead and report whenever it actually reflows.
	if (typeof ResizeObserver === "function") {
		var heightObserver = new ResizeObserver(function () { reportHeight(); });
		heightObserver.observe(document.documentElement);
		heightObserver.observe(document.body);
	}
	for (var loadIndex = 0; loadIndex < document.images.length; loadIndex += 1) {
		document.images[loadIndex].addEventListener("load", reportHeight);
		document.images[loadIndex].addEventListener("error", reportHeight);
	}
	window.addEventListener("load", reportHeight);
	parent.postMessage({
		__emailIframeReady: true,
		nonce: nonce,
		textLength: ((document.body && document.body.innerText) || "").length,
		laidOut: bodyLaidOut()
	}, "*");
	reportHeight();
	setTimeout(reportHeight, 400);
})();
<\/script>`;
}

/**
 * Renders email HTML inside a sandboxed iframe.
 *
 * Security model:
 * - DOMPurify sanitises the HTML before injection.
 * - The iframe sandbox does NOT include `allow-same-origin`, so even if
 *   DOMPurify has a bypass the attacker's code runs in an opaque origin
 *   with no access to the parent page's cookies, DOM, or API.
 * - Because the iframe is cross-origin we cannot read `contentDocument`
 *   for auto-sizing. Instead, the injected HTML includes a tiny inline
 *   script that posts its body height to the parent via `postMessage`.
 *   The `allow-scripts` flag is required for this, but scripts inside
 *   the opaque-origin sandbox cannot access anything useful.
 * - A strict CSP meta tag blocks external resource loads inside the
 *   iframe as a defense-in-depth layer.
 * - `allow-popups-to-escape-sandbox` lets links the user clicks open as
 *   normal, full-origin tabs. Without it, popups inherit this iframe's
 *   sandbox (no `allow-same-origin` -> opaque "null" origin) and the
 *   destination app crashes reading cookies/localStorage. This flag only
 *   affects newly-opened tabs; the email body itself stays fully
 *   sandboxed with no same-origin access to the parent page.
 */
export default function EmailIframe({
	messageId,
	body,
	mailboxId,
	folderId,
	bodyExternal,
	inlineAttachments,
	autoSize,
}: EmailIframeProps) {
	const iframeRef = useRef<HTMLIFrameElement>(null);
	const [height, setHeight] = useState(autoSize ? 100 : 0);
	const [remoteImagesForMessageId, setRemoteImagesForMessageId] = useState<
		string | null
	>(null);
	const loadRemoteImages = remoteImagesForMessageId === messageId;
	const [hasRemoteImages, setHasRemoteImages] = useState(false);
	const [nothingToShow, setNothingToShow] = useState(false);

	useEffect(() => {
		const iframe = iframeRef.current;
		const frameWindow = iframe?.contentWindow;
		if (!iframe || !frameWindow) return;

		iframe.srcdoc = EMPTY_EMAIL_IFRAME_DOCUMENT;
		ensureLinkTargetHook();
		const nonce = crypto.randomUUID();
		const controller = new AbortController();
		let iframeReady = false;
		let payloads: InlineImagePayload[] | null = null;
		let payloadPosted = false;
		let frameReported = false;
		// Reporting in is not enough: Chrome has been seen running the document's
		// script while its body never gets a layout box, leaving a visible frame
		// stuck at its 100px start with nothing drawn. Only a body that is
		// actually laid out ends the retry ladder.
		let frameLaidOut = false;
		let frameRetryTimer: ReturnType<typeof setTimeout> | null = null;
		let frameRetries = 0;
		const renderStartedAt = performance.now();
		let firstReportMs: number | null = null;
		let reportedHeight: number | null = null;
		let frameTextLength: number | null = null;
		let reportSent = false;
		let reportTimer: ReturnType<typeof setTimeout> | null = null;
		const clearFrameRetry = () => {
			if (frameRetryTimer !== null) {
				clearTimeout(frameRetryTimer);
				frameRetryTimer = null;
			}
		};

		// The sender's <style> blocks stay: mail is laid out by them (hidden
		// preheaders, button colors, mobile rules), and FORCE_BODY keeps the ones
		// in <head>. They can load nothing the frame's CSP does not already allow.
		let cleanBody = DOMPurify.sanitize(body, {
			USE_PROFILES: { html: true },
			ADD_ATTR: ["target"],
			FORCE_BODY: true,
		});

		const template = document.createElement("template");
		template.innerHTML = cleanBody;
		// DOMPurify allows data-* through by default, so a sender can ship these
		// internal markers themselves and forge the rendering contract - claiming
		// an image is already drawn, or blocking one to hide content. They mean
		// nothing until the walks below stamp them from actual policy.
		for (const forged of template.content.querySelectorAll(
			"[data-remote-image-blocked], [data-remote-image-drawn]",
		)) {
			forged.removeAttribute("data-remote-image-blocked");
			forged.removeAttribute("data-remote-image-drawn");
		}
		const referencedCids: string[] = [];
		const cidPictures = new Set<Element>();
		// Set by the same walk that strips, so the privacy banner offers "Load
		// images" exactly when opting in would actually reveal something.
		let togglesRemoteImages = false;
		for (const image of template.content.querySelectorAll("img")) {
			image.removeAttribute("data-email-inline-cid");
			const source = image.getAttribute("src")?.trim() ?? "";
			const sourceSet = image.getAttribute("srcset") ?? "";
			const isCidSource = /^cid:/i.test(source);
			const normalizedCid = isCidSource
				? normalizeInlineContentId(source)
				: null;
			if (isCidSource) image.removeAttribute("src");
			if (normalizedCid) {
				referencedCids.push(source);
				image.setAttribute("data-email-inline-cid", normalizedCid);
				const picture = image.closest("picture");
				if (picture) cidPictures.add(picture);
			}
			const cidSourceSet = isCidSource || sourceSetContainsCid(sourceSet);
			if (cidSourceSet) image.removeAttribute("srcset");
			const remoteSourceSet =
				!cidSourceSet && sourceSetContainsRemoteImage(sourceSet);
			const sourceKind = classifyImageSource(source);
			if (sourceKind === "loadable" || remoteSourceSet) {
				togglesRemoteImages = true;
			}
			// An opted-in srcset still draws this image, so stripping an unloadable
			// src must not also mark it blocked - the stylesheet would hide a
			// picture the reader just asked for and "Load images" would do nothing.
			const drawnBySourceSet = remoteSourceSet && loadRemoteImages;
			if (
				sourceKind === "unloadable" ||
				(sourceKind === "loadable" && !loadRemoteImages)
			) {
				image.removeAttribute("src");
				if (!drawnBySourceSet) {
					image.setAttribute("data-remote-image-blocked", "true");
				}
			}
			if (remoteSourceSet && !loadRemoteImages) {
				image.removeAttribute("srcset");
			}
		}
		for (const source of template.content.querySelectorAll("source[srcset]")) {
			const sourceSet = source.getAttribute("srcset") ?? "";
			const picture = source.closest("picture");
			const cidOwned =
				(picture && cidPictures.has(picture)) || sourceSetContainsCid(sourceSet);
			const remoteSourceSet =
				!cidOwned && sourceSetContainsRemoteImage(sourceSet);
			if (remoteSourceSet) togglesRemoteImages = true;
			if (cidOwned || (remoteSourceSet && !loadRemoteImages)) {
				source.removeAttribute("srcset");
			} else if (remoteSourceSet && sourceCanDraw(source)) {
				// This <source> survived the opt-in, so the picture still draws even
				// though the <img>'s own unloadable src blocked it above: that walk
				// runs first and cannot see a sibling. Reaching here at all means
				// loadRemoteImages, so the blocked state is untouched.
				const drawn = picture?.querySelector("img");
				if (drawn) {
					drawn.removeAttribute("data-remote-image-blocked");
					// Its own src and srcset are gone, so the "nothing left to draw"
					// rule would hide it on the sibling's behalf.
					drawn.setAttribute("data-remote-image-drawn", "true");
				}
			}
		}
		setHasRemoteImages(togglesRemoteImages);
		// An auto-sized frame's viewport is the frame itself, so a viewport-relative
		// height is circular: a 100vh box that scrolls its content pins the frame
		// at its starting height and the message reads as blank. Let it size to
		// its content instead.
		if (autoSize) {
			for (const element of template.content.querySelectorAll<HTMLElement>("[style]")) {
				for (const property of VIEWPORT_SIZED_PROPERTIES) {
					if (VIEWPORT_UNIT.test(element.style.getPropertyValue(property))) {
						element.style.removeProperty(property);
					}
				}
			}
		}
		// What the reader can read: the sender's stylesheets are text nodes too.
		const readable = template.content.cloneNode(true) as DocumentFragment;
		for (const style of readable.querySelectorAll("style")) style.remove();
		const sanitizedTextLength = readable.textContent?.trim().length ?? 0;
		setNothingToShow(sanitizedTextLength === 0 && !template.content.querySelector("img"));
		cleanBody = template.innerHTML;
		const plannedImages = planReferencedInlineImages(
			referencedCids,
			inlineAttachments,
		);

		const padding = autoSize ? "0" : "24px";
		const postInlineImages = () => {
			if (
				payloadPosted ||
				!iframeReady ||
				payloads === null ||
				controller.signal.aborted
			) return;
			payloadPosted = true;
			frameWindow.postMessage({
				__emailIframeInlineImages: true,
				nonce,
				images: payloads,
			}, "*");
		};
		const handleMessage = (event: MessageEvent) => {
			if (event.source !== frameWindow) return;
			if (
				!event.data ||
				typeof event.data !== "object" ||
				event.data.nonce !== nonce
			) return;
			frameReported = true;
			if (event.data.laidOut === true) {
				frameLaidOut = true;
				clearFrameRetry();
			}
			firstReportMs ??= Math.round(performance.now() - renderStartedAt);
			if (event.data.__emailIframeReady === true) {
				iframeReady = true;
				if (typeof event.data.textLength === "number") {
					frameTextLength = event.data.textLength;
				}
				postInlineImages();
				return;
			}
			if (
				event.data.__emailIframeHeight === true &&
				typeof event.data.height === "number"
			) {
				reportedHeight = event.data.height;
			}
			if (
				autoSize &&
				event.data.__emailIframeHeight === true &&
				typeof event.data.height === "number" &&
				Number.isFinite(event.data.height) &&
				event.data.height > 0 &&
				event.data.height <= 1_000_000
			) {
				setHeight(Math.ceil(event.data.height));
			}
		};
		window.addEventListener("message", handleMessage);

		// Use srcdoc so the iframe is truly sandboxed (no same-origin access).
		// We can't use doc.write() because that requires allow-same-origin.
		const srcdoc = `<!DOCTYPE html>
<html>
<head>
<base target="_blank">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:${loadRemoteImages ? " https:" : ""}; script-src 'unsafe-inline';">
<style>
* { box-sizing: border-box; }
html {
	background: #ffffff;
	color-scheme: light;
}
body {
	font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
	font-size: 14px;
	line-height: 1.6;
	color: #1a1a1a;
	background: #ffffff;
	padding: ${padding};
	margin: 0;
	word-wrap: break-word;
	overflow-wrap: break-word;
	${autoSize ? "overflow: hidden;" : ""}
}
[style*="position: fixed"], [style*="position:fixed"], [style*="position: absolute"], [style*="position:absolute"] {
	position: relative !important;
}
a { color: #2563eb; }
img { max-width: 100%; height: auto; }
/* An image whose source was stripped has nothing left to render, so hide it
   outright rather than leave a broken-image glyph or an alt-text box in the
   message. The second selector catches images stripped down to no source at
   all (a remote-only srcset, say); images still waiting on the inline-image
   bridge keep data-email-inline-cid and stay visible. The privacy banner above
   the frame is the only affordance the reader needs. */
img[data-remote-image-blocked],
img:not([src]):not([srcset]):not([data-email-inline-cid]):not([data-remote-image-drawn]) { display: none !important; }
blockquote {
	border-inline-start: 3px solid #d1d5db;
	padding-inline-start: 1em;
	margin-inline-start: 0;
	color: #6b7280;
}
pre {
	background: #f3f4f6;
	padding: 12px;
	border-radius: 6px;
	overflow-x: auto;
	font-size: 13px;
}
table { border-collapse: collapse; max-width: 100%; }
td, th { padding: 4px 8px; }
p { margin: 4px 0; }
h1, h2, h3 { margin: 8px 0 4px; }
ul, ol { padding-inline-start: 20px; margin: 4px 0; }
</style>
</head>
<body dir="auto">${cleanBody}${iframeBridgeScript(nonce, plannedImages)}</body>
</html>`;
		iframe.srcdoc = srcdoc;

		const retryFrameLoad = () => {
			if (controller.signal.aborted || frameLaidOut) return;
			// A hidden frame cannot lay out; wait until it is shown.
			if (iframe.getClientRects().length === 0) {
				frameRetryTimer = setTimeout(retryFrameLoad, FRAME_LOAD_RETRY_MS);
				return;
			}
			if (frameRetries >= FRAME_LOAD_MAX_RETRIES) return;
			frameRetries += 1;
			// The reloaded document asks for its inline images again.
			iframeReady = false;
			payloadPosted = false;
			// The empty-string reset is what reliably forces a new navigation;
			// assigning the document alone is the assignment that was dropped.
			iframe.srcdoc = "";
			iframe.srcdoc = srcdoc;
			frameRetryTimer = setTimeout(retryFrameLoad, FRAME_LOAD_RETRY_MS);
		};
		frameRetryTimer = setTimeout(retryFrameLoad, FRAME_LOAD_RETRY_MS);

		// One content-free report per render, so a body that stays blank on one
		// laptop shows up in the Worker logs with its build, browser and sizes.
		const sendReport = (trigger: MessageViewerReport["trigger"]) => {
			if (reportSent || !mailboxId) return;
			reportSent = true;
			api.reportMessageViewer(mailboxId, {
				messageId,
				folderId: folderId ?? null,
				bodyExternal: bodyExternal ?? false,
				outcome: !frameReported
					? "never_reported"
					: (sanitizedTextLength > 0 && frameTextLength === 0) ||
						  (!frameLaidOut && iframe.getClientRects().length > 0)
						? "blank"
						: "rendered",
				trigger,
				elapsedMs: Math.round(performance.now() - renderStartedAt),
				retries: frameRetries,
				firstReportMs,
				reportedHeight,
				frameTextLength,
				bodyLength: body.length,
				sanitizedLength: cleanBody.length,
				sanitizedTextLength,
				frameClientWidth: iframe.clientWidth,
				frameClientHeight: iframe.clientHeight,
				frameDisplayed: iframe.getClientRects().length > 0,
				remoteImagesBlocked: togglesRemoteImages && !loadRemoteImages,
				inlineImageCount: plannedImages.length,
				documentVisibility: document.visibilityState,
				viewportWidth: window.innerWidth,
				viewportHeight: window.innerHeight,
				devicePixelRatio: window.devicePixelRatio,
				build: import.meta.url.slice(-200),
			});
		};
		reportTimer = setTimeout(() => sendReport("settled"), MESSAGE_VIEWER_REPORT_MS);

		if (mailboxId && plannedImages.length > 0) {
			void Promise.resolve().then(() => controller.signal.aborted
				? []
				: downloadInlineImages(
					plannedImages,
					mailboxId,
					messageId,
					controller.signal,
				)).then((downloaded) => {
				if (controller.signal.aborted) return;
				payloads = downloaded;
				postInlineImages();
			});
		} else {
			payloads = [];
		}

		return () => {
			if (reportTimer !== null) clearTimeout(reportTimer);
			if (performance.now() - renderStartedAt >= FRAME_LOAD_RETRY_MS) {
				sendReport("left");
			}
			controller.abort();
			clearFrameRetry();
			window.removeEventListener("message", handleMessage);
		};
	}, [body, autoSize, bodyExternal, folderId, inlineAttachments, loadRemoteImages, mailboxId, messageId]);

	const frame = (
		<iframe
			ref={iframeRef}
			className={nothingToShow ? "hidden" : "block w-full border-0"}
			style={autoSize ? { height: `${height}px` } : { height: "100%" }}
			sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox allow-top-navigation-by-user-activation"
			aria-label="Email content"
		/>
	);

	// The wrapper renders whether or not the banner does: swapping the root
	// element would remount the iframe and blank the message the moment the
	// sanitize walk reports that this body has remote images.
	return (
		<div className={autoSize ? "w-full" : "flex h-full w-full flex-col"}>
			{hasRemoteImages && (
				<div className="flex items-center justify-between gap-3 rounded-md bg-kumo-recessed px-3 py-1.5 text-xs text-kumo-subtle">
					<span>{loadRemoteImages ? "Images are showing for this message." : "Images in this message load when you ask."}</span>
					<Button
						size="xs"
						variant="secondary"
						className="shrink-0"
						onClick={() => setRemoteImagesForMessageId((current) => (current === messageId ? null : messageId))}
					>
						{loadRemoteImages ? "Hide images" : "Load images"}
					</Button>
				</div>
			)}
			{nothingToShow && <p className="py-2 text-sm text-kumo-subtle">This email has no text.</p>}
			{frame}
		</div>
	);
}
