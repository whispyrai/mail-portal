import { Button, LinkButton, buttonVariants } from "@cloudflare/kumo";
import {
	ArrowLeftIcon,
	ArrowSquareOutIcon,
	DownloadSimpleIcon,
	FileIcon,
	FilePdfIcon,
	ImageIcon,
	MagnifyingGlassMinusIcon,
	MagnifyingGlassPlusIcon,
	WarningCircleIcon,
} from "@phosphor-icons/react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router";
import type { MailboxAttachmentItem } from "../../../shared/mailbox-attachments.ts";
import { useIsPhone } from "~/components/ui/Sheet";
import { formatBytes } from "~/lib/utils";
import { attachmentsApi } from "~/services/attachments-api";
import { useAttachmentDownload } from "./attachment-download.ts";
import { fileTypeLabel, previewTypeForAttachment } from "./attachment-preview.ts";
import { DOCX_PREVIEW_LIMIT, readDocxParagraphs } from "./docx-preview";

export type PreviewAttachment = Pick<
	MailboxAttachmentItem,
	"id" | "emailId" | "filename" | "mimetype" | "size"
>;

type AttachmentDownload = ReturnType<typeof useAttachmentDownload>;

/** "PDF · 18 MB" */
export function attachmentFacts(attachment: PreviewAttachment): string {
	const type = fileTypeLabel(attachment.filename);
	const size = formatBytes(attachment.size);
	return type ? `${type} · ${size}` : size;
}

export function AttachmentIcon({ attachment, size }: { attachment: PreviewAttachment; size: number }) {
	const type = previewTypeForAttachment(attachment.filename, attachment.mimetype);
	const Icon = type === "pdf" ? FilePdfIcon : type === "image" ? ImageIcon : FileIcon;
	return <Icon size={size} aria-hidden="true" />;
}

export function DownloadButton({
	attachment,
	download,
	variant = "secondary",
}: {
	attachment: PreviewAttachment;
	download: AttachmentDownload;
	variant?: "primary" | "secondary";
}) {
	return (
		<Button
			variant={variant}
			size="sm"
			icon={<DownloadSimpleIcon size={16} />}
			loading={download.downloadingId === attachment.id}
			onClick={() => void download.download(attachment)}
		>
			Download
		</Button>
	);
}

export function DownloadError({ download }: { download: AttachmentDownload }) {
	if (!download.error) return null;
	return (
		<div className="flex items-center justify-between gap-3 bg-kumo-danger-tint px-4 py-2 text-sm text-kumo-danger" role="alert">
			<span>{download.error}</span>
			<Button variant="ghost" size="sm" onClick={download.clearError}>Dismiss</Button>
		</div>
	);
}

/** The kind of preview this browser can show in place, if any. */
export function inlinePreviewType(attachment: PreviewAttachment) {
	const type = previewTypeForAttachment(attachment.filename, attachment.mimetype);
	if (type === "pdf" && typeof navigator !== "undefined" && !navigator.pdfViewerEnabled) return null;
	return type === "docx" && attachment.size > DOCX_PREVIEW_LIMIT ? null : type;
}

/**
 * The file itself: a PDF in the browser's viewer, an image fitted to the space,
 * or a calm card with Download for a file the browser cannot show.
 */
export function AttachmentView({
	mailboxId,
	attachment,
	download,
}: {
	mailboxId: string;
	attachment: PreviewAttachment;
	download: AttachmentDownload;
}) {
	const [attempt, setAttempt] = useState(0);
	const [failed, setFailed] = useState(false);
	const previewType = inlinePreviewType(attachment);
	const url = attachmentsApi.attachmentDownloadUrl(mailboxId, attachment.emailId, attachment.id);

	if (previewType === null) {
		return (
			<CardFrame>
				<FileDownloadCard mailboxId={mailboxId} attachment={attachment} download={download} />
			</CardFrame>
		);
	}

	if (failed) {
		return (
			<CardFrame failed>
				<FileSummary attachment={attachment} sentence="This preview did not load. Try again, or download the file." failed>
					<Button variant="primary" size="sm" onClick={() => { setFailed(false); setAttempt((value) => value + 1); }}>
						Try again
					</Button>
					<DownloadButton attachment={attachment} download={download} />
				</FileSummary>
			</CardFrame>
		);
	}

	if (previewType === "docx") {
		return <DocxView key={`${attachment.id}:${attempt}`} url={url} onFail={() => setFailed(true)} />;
	}
	return previewType === "pdf" ? (
		<PdfView key={`${attachment.id}:${attempt}`} url={url} filename={attachment.filename} onFail={() => setFailed(true)} />
	) : (
		<ImagePreview key={`${attachment.id}:${attempt}`} url={url} filename={attachment.filename} onFail={() => setFailed(true)} />
	);
}

/** A file the browser cannot show in place: its name, size and Download (and Open for a PDF). */
export function FileDownloadCard({
	mailboxId,
	attachment,
	download,
	title,
}: {
	mailboxId: string;
	attachment: PreviewAttachment;
	download: AttachmentDownload;
	title?: ReactNode;
}) {
	const isPdf = previewTypeForAttachment(attachment.filename, attachment.mimetype) === "pdf";
	return (
		<FileSummary attachment={attachment} title={title} sentence="Download this file to open it on your device.">
			{isPdf && (
				<LinkButton
					href={attachmentsApi.attachmentDownloadUrl(mailboxId, attachment.emailId, attachment.id)}
					target="_blank"
					rel="noopener noreferrer"
					variant="primary"
					size="sm"
					icon={<ArrowSquareOutIcon size={16} />}
				>
					Open
				</LinkButton>
			)}
			<DownloadButton attachment={attachment} download={download} variant={isPdf ? "secondary" : "primary"} />
		</FileSummary>
	);
}

/** Zoom steps a phone offers; the browser's viewer fits the page to the width until one is picked. */
const PDF_ZOOM = [75, 100, 150, 200, 300];

function PdfView({ url, filename, onFail }: { url: string; filename: string; onFail: () => void }) {
	const phone = useIsPhone();
	// On a phone the viewer fits a whole page into 390 px and hides its own zoom, so the preview carries one.
	const [zoom, setZoom] = useState<number | null>(null);
	const step = zoom === null ? -1 : PDF_ZOOM.indexOf(zoom);
	return (
		<div className="flex size-full min-h-0 flex-col">
			<iframe
				key={zoom ?? "fit"}
				src={phone ? `${url}${zoom ? `#zoom=${zoom}` : "#view=FitH"}` : url}
				aria-label={filename}
				onLoad={(event) => {
					// A missing file answers with an error page instead of the PDF.
					const type = event.currentTarget.contentDocument?.contentType;
					if (type && type !== "application/pdf") onFail();
				}}
				className="min-h-0 w-full flex-1 border-0 bg-kumo-recessed"
			/>
			{phone && (
				<div className="flex shrink-0 justify-center border-t border-kumo-line bg-kumo-base py-1">
					<div className="flex items-center gap-1">
						<Button variant="ghost" size="sm" shape="circle" aria-label="Zoom out" icon={<MagnifyingGlassMinusIcon size={18} />}
							disabled={zoom === null} onClick={() => setZoom(step > 0 ? PDF_ZOOM[step - 1]! : null)} />
						<span className="min-w-12 text-center text-sm tabular-nums text-kumo-strong" aria-live="polite">{zoom ? `${zoom}%` : "Fit width"}</span>
						<Button variant="ghost" size="sm" shape="circle" aria-label="Zoom in" icon={<MagnifyingGlassPlusIcon size={18} />}
							disabled={step === PDF_ZOOM.length - 1} onClick={() => setZoom(PDF_ZOOM[step + 1]!)} />
						{zoom && <Button variant="secondary" size="sm" onClick={() => setZoom(null)}>Fit width</Button>}
					</div>
				</div>
			)}
		</div>
	);
}

function DocxView({ url, onFail }: { url: string; onFail: () => void }) {
	const [paragraphs, setParagraphs] = useState<string[] | null>(null);
	const failure = useRef(onFail);
	failure.current = onFail;
	useEffect(() => {
		const load = new AbortController();
		void fetch(url, { signal: load.signal }).then(readDocxParagraphs)
			.then((text) => { if (!load.signal.aborted) setParagraphs(text); })
			.catch(() => { if (!load.signal.aborted) failure.current(); });
		return () => load.abort();
	}, [url]);
	return <div className="size-full min-h-0 overflow-y-auto">
		{paragraphs ? <article className="mx-auto max-w-prose space-y-3 px-5 py-5 text-sm text-kumo-strong">
			<p className="border-b border-kumo-line pb-2 text-xs text-kumo-subtle">Text preview. Download for the original formatting.</p>
			{paragraphs.map((text, index) => <p key={index} dir="auto" className="break-words">{text || <br />}</p>)}
		</article> : <p role="status" className="p-5 text-sm text-kumo-subtle">Opening document…</p>}
	</div>;
}

function ImagePreview({ url, filename, onFail }: { url: string; filename: string; onFail: () => void }) {
	const [loaded, setLoaded] = useState(false);
	return (
		<div className="relative size-full min-h-0">
			{!loaded && <div className="absolute inset-4 animate-pulse rounded-lg bg-kumo-fill sm:inset-6 motion-reduce:animate-none" aria-hidden="true" />}
			<img
				src={url}
				alt={filename}
				onLoad={() => setLoaded(true)}
				onError={onFail}
				className={`absolute inset-0 m-auto max-h-[calc(100%-2rem)] max-w-[calc(100%-2rem)] rounded-md shadow-sm sm:max-h-[calc(100%-3rem)] sm:max-w-[calc(100%-3rem)] ${loaded ? "" : "invisible"}`}
			/>
		</div>
	);
}

function CardFrame({ failed = false, children }: { failed?: boolean; children: ReactNode }) {
	return (
		<div className="grid size-full min-h-0 place-items-center overflow-auto p-4 sm:p-6" role={failed ? "alert" : undefined}>
			<div className="w-full max-w-sm rounded-xl border border-kumo-line bg-kumo-base p-6 shadow-sm">{children}</div>
		</div>
	);
}

function FileSummary({
	attachment,
	title,
	sentence,
	failed = false,
	children,
}: {
	attachment: PreviewAttachment;
	title?: ReactNode;
	sentence: string;
	failed?: boolean;
	children: ReactNode;
}) {
	return (
		<div className="text-center">
			<span className={`mx-auto grid size-12 place-items-center rounded-lg ${failed ? "bg-kumo-danger-tint text-kumo-danger" : "bg-kumo-fill text-kumo-strong"}`}>
				{failed ? <WarningCircleIcon size={24} aria-hidden="true" /> : <AttachmentIcon attachment={attachment} size={24} />}
			</span>
			<div dir="auto" className="mt-4 text-sm font-semibold text-kumo-default [overflow-wrap:anywhere]">{title ?? attachment.filename}</div>
			<p className="mt-1 text-xs text-kumo-subtle">{attachmentFacts(attachment)}</p>
			<p className="mt-3 text-sm text-kumo-strong">{sentence}</p>
			<div className="mt-5 flex flex-wrap justify-center gap-2">{children}</div>
		</div>
	);
}

interface AttachmentPreviewProps {
	mailboxId: string;
	attachment: MailboxAttachmentItem;
	showBack: boolean;
	focusHeading: boolean;
	onBack: () => void;
}

/** The Files preview: the file with its message, Download and a way to the message. */
export default function AttachmentPreview({
	mailboxId,
	attachment,
	showBack,
	focusHeading,
	onBack,
}: AttachmentPreviewProps) {
	const headingRef = useRef<HTMLHeadingElement>(null);
	const download = useAttachmentDownload(mailboxId);
	const previewable = inlinePreviewType(attachment) !== null;
	const messageUrl = `/mailbox/${encodeURIComponent(mailboxId)}/emails/${encodeURIComponent(attachment.message.folderId)}?email=${encodeURIComponent(attachment.emailId)}`;

	useEffect(() => {
		if (focusHeading) headingRef.current?.focus();
	}, [attachment.id, focusHeading]);

	return (
		<div className="flex min-h-0 flex-1 flex-col bg-kumo-base">
			<div className="shrink-0 border-b border-kumo-line px-4 py-3 sm:px-5">
				{showBack && (
					<Button variant="ghost" size="sm" icon={<ArrowLeftIcon size={16} className="rtl:-scale-x-100" />} onClick={onBack} className="mb-2">
						Back to files
					</Button>
				)}
				<div className="flex min-w-0 flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
					<div className="min-w-0">
						<h2
							ref={headingRef}
							tabIndex={-1}
							dir="auto"
							className="text-base font-semibold text-kumo-default [overflow-wrap:anywhere] focus:outline-none"
						>
							{attachment.filename}
						</h2>
						<p className="mt-0.5 text-sm text-kumo-subtle">{attachmentFacts(attachment)}</p>
					</div>
					<div className="flex shrink-0 flex-wrap gap-2">
						{previewable && <DownloadButton attachment={attachment} download={download} />}
						<Link to={messageUrl} className={buttonVariants({ variant: "secondary", size: "sm" })}>
							<ArrowSquareOutIcon size={16} aria-hidden="true" />
							Open message
						</Link>
					</div>
				</div>
				<p dir="auto" className="mt-2 truncate text-sm text-kumo-subtle">
					<span className="font-medium text-kumo-default">{attachment.message.subject || "(No subject)"}</span>
					<span aria-hidden="true"> · </span>
					{attachment.message.sender}
				</p>
			</div>
			<DownloadError download={download} />
			<div className={previewable ? "h-[min(70dvh,720px)] min-h-80 bg-kumo-recessed" : "bg-kumo-recessed"}>
				<AttachmentView mailboxId={mailboxId} attachment={attachment} download={download} />
			</div>
		</div>
	);
}
