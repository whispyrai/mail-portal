// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import { Button } from "@cloudflare/kumo";
import { ShieldCheckIcon } from "@phosphor-icons/react";
import { useEffect, useMemo, useRef, useState } from "react";
import { fitMail, mailDocument, prepareMail, replaceMissingPictures, setMailMode, showImages, showQuotedText } from "~/lib/mail-frame";
import api from "~/services/api";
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
	/** Mail someone sent us: its quoted history folds away. */
	received?: boolean;
	/** The reader clicked or typed inside this message. */
	onActivate?: () => void;
	/** Suspected or reported phishing: the body shows without working links. */
	linksOff?: boolean;
	/** The body has its final height: words fitted and every picture in (or given up). Called once per body. */
	onSized?: () => void;
}

// Past the first paint and any late image, so a "settled" report states the final outcome. A reader who leaves
// sooner still gets a "left" report once the frame had time to load, which keeps instant rerenders out of the logs.
const MESSAGE_VIEWER_REPORT_MS = 3_000;
const LEFT_REPORT_AFTER_MS = 700;

const appMode = () => document.documentElement.dataset.mode;

/**
 * Renders a message body in a sandboxed frame that runs no script.
 *
 * - DOMPurify sanitises the HTML; the sandbox withholds `allow-scripts` and the document's policy allows no script.
 * - `allow-same-origin` lets the page fit, measure and wire the document directly, with no script inside it.
 * - Pictures load only from our own origin: remote ones through the image route, embedded ones as attachments.
 * - `allow-popups-to-escape-sandbox` lets a clicked link open as a normal tab.
 */
export default function EmailIframe({
	messageId,
	body,
	mailboxId,
	folderId,
	bodyExternal,
	inlineAttachments,
	received = false,
	onActivate,
	linksOff = false,
	onSized,
}: EmailIframeProps) {
	const iframeRef = useRef<HTMLIFrameElement>(null);
	const [height, setHeight] = useState(0);
	const [quotesOpen, setQuotesOpen] = useState(false);
	const [previewingId, setPreviewingId] = useState<string | null>(null);
	const [missingPictures, setMissingPictures] = useState(0);
	const previewing = previewingId === null ? undefined : inlineAttachments?.find((attachment) => attachment.id === previewingId);
	const onActivateRef = useRef(onActivate);
	onActivateRef.current = onActivate;
	const onSizedRef = useRef(onSized);
	onSizedRef.current = onSized;
	const quotesOpenRef = useRef(quotesOpen);
	quotesOpenRef.current = quotesOpen;

	const prepared = useMemo(
		() => (typeof document === "undefined" ? null : prepareMail(body, { messageId, mailboxId, attachments: inlineAttachments, linksOff, received })),
		[body, messageId, mailboxId, inlineAttachments, linksOff, received],
	);
	const srcDoc = useMemo(() => (prepared ? mailDocument(prepared, appMode()) : undefined), [prepared]);
	const nothingToShow = prepared !== null && prepared.textLength === 0 && !prepared.hasImages;
	useEffect(() => {
		if (nothingToShow) onSizedRef.current?.();
	}, [nothingToShow]);

	useEffect(() => {
		const iframe = iframeRef.current;
		if (!iframe || !prepared) return;
		const controller = new AbortController();
		const startedAt = performance.now();
		let loadedAt: number | null = null;
		let reportedHeight: number | null = null;
		let detachFrame = () => {};
		let sized = false;
		setMissingPictures(0);

		const attach = () => {
			const doc = iframe.contentDocument;
			const root = doc?.getElementById("mail-root");
			if (!doc || !root) return;
			detachFrame();
			loadedAt ??= performance.now();
			const frameController = new AbortController();
			const { signal } = frameController;
			setMailMode(doc, appMode());
			showQuotedText(doc, quotesOpenRef.current);

			const measure = () => {
				const next = fitMail(doc);
				reportedHeight = next;
				setHeight(next);
			};
			// The content changes size as pictures arrive and quotes open; the frame changes width with the window. Fitting
			// resizes what is observed, so it runs on the next frame rather than inside the observer's own loop.
			let pending = 0;
			const resizeObserver = new ResizeObserver(() => {
				pending ||= requestAnimationFrame(() => {
					pending = 0;
					measure();
				});
			});
			resizeObserver.observe(root);
			resizeObserver.observe(iframe);
			const modeObserver = new MutationObserver(() => setMailMode(doc, appMode()));
			modeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-mode"] });
			measure();
			showImages(doc);
			// WebKit sends no resize observations (and runs no listeners) out of a frame without scripts while its pictures
			// arrive, so until they are all in, the page measures once per frame. The last measure is the body's height.
			let watching = 0;
			const watchPictures = () => {
				setMissingPictures(replaceMissingPictures(doc));
				if (Math.ceil(root.getBoundingClientRect().top + root.scrollHeight) !== reportedHeight) measure();
				watching = [...doc.images].some((image) => !image.complete) ? requestAnimationFrame(watchPictures) : 0;
				if (!watching && !sized) {
					sized = true;
					onSizedRef.current?.();
				}
			};
			watchPictures();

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
			// A picture the message carries opens in the preview, unless the sender made it a link of their own.
			doc.addEventListener("click", (event) => {
				const image = (event.target as Element).closest("img[data-attachment-id]");
				if (!image || !image.closest("a")?.hasAttribute("data-inline-picture")) return;
				event.preventDefault();
				setPreviewingId(image.getAttribute("data-attachment-id"));
			}, { signal });

			detachFrame = () => {
				frameController.abort();
				cancelAnimationFrame(pending);
				cancelAnimationFrame(watching);
				resizeObserver.disconnect();
				modeObserver.disconnect();
			};
		};

		// WebKit runs none of the document listeners above in a frame without scripts. Focus leaving the page for this
		// frame is the signal every engine gives the page.
		window.addEventListener("blur", () => {
			if (document.activeElement === iframe) onActivateRef.current?.();
		}, { signal: controller.signal });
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
				remoteImagesBlocked: false,
				inlineImageCount: inlineAttachments?.filter((attachment) => attachment.content_id).length ?? 0,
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
		};
	}, [prepared, body, bodyExternal, folderId, mailboxId, messageId, inlineAttachments]);

	useEffect(() => {
		const doc = iframeRef.current?.contentDocument;
		if (doc?.getElementById("mail-root")) showQuotedText(doc, quotesOpen);
	}, [quotesOpen]);

	return (
		<div className="w-full">
			{received && prepared?.privateImages && (
				<p className="flex items-center gap-1.5 text-xs text-kumo-subtle">
					<ShieldCheckIcon size={16} aria-hidden="true" className="shrink-0" />
					{missingPictures ? `Pictures load privately · ${missingPictures} couldn't be found` : "Pictures load privately · the sender can't track you"}
				</p>
			)}
			{nothingToShow && <p className="py-2 text-sm text-kumo-subtle">This email has no text.</p>}
			{srcDoc !== undefined && (
				<iframe
					key={messageId}
					ref={iframeRef}
					srcDoc={srcDoc}
					className={nothingToShow ? "hidden" : "my-2.5 block w-full rounded-lg border-0"}
					style={{ height: `${height}px` }}
					sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"
					aria-label="Email content"
				/>
			)}
			{prepared?.quoted && (
				<Button size="xs" variant="ghost" className="-ms-2 mb-1" onClick={() => setQuotesOpen((open) => !open)} aria-expanded={quotesOpen}>
					{quotesOpen ? "Hide quoted text" : "Show quoted text"}
				</Button>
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
