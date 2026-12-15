import { Button, Dialog } from "@cloudflare/kumo";
import { XIcon } from "@phosphor-icons/react";
import { useState } from "react";
import { useAttachmentDownload } from "./attachment-download.ts";
import {
	AttachmentIcon,
	AttachmentView,
	DownloadButton,
	DownloadError,
	FileDownloadCard,
	attachmentFacts,
	inlinePreviewType,
	type PreviewAttachment,
} from "./AttachmentPreview";
import { BidiText } from "~/components/ui/BidiText";

/**
 * An attachment opened from a message. A file the browser can show fills the
 * phone screen or a large desktop window; any other file is a small card with Download.
 */
export default function AttachmentPreviewDialog({
	mailboxId,
	attachment,
	onClose,
}: {
	mailboxId: string;
	attachment: PreviewAttachment | null;
	onClose: () => void;
}) {
	const download = useAttachmentDownload(mailboxId);
	// Keep the last file on screen while the dialog animates closed.
	const [shown, setShown] = useState(attachment);
	if (attachment && attachment !== shown) setShown(attachment);
	const previewable = shown !== null && inlinePreviewType(shown) !== null;
	const close = (
		<Dialog.Close
			render={(props) => (
				<Button {...props} variant="ghost" size="sm" shape="square" icon={<XIcon size={18} />} aria-label="Close preview" />
			)}
		/>
	);

	return (
		<Dialog.Root open={attachment !== null} onOpenChange={(open) => !open && onClose()}>
			<Dialog
				className={previewable
					? "flex h-full w-screen max-w-none min-w-0 flex-col rounded-none p-0 sm:h-[calc(100%-3rem)] sm:w-[min(72rem,calc(100vw-3rem))] sm:max-w-none sm:rounded-xl"
					: "w-[calc(100vw-2rem)] min-w-0 p-6 pt-10 sm:w-96"}
			>
				{shown && previewable && (
					<>
						<div className="flex shrink-0 items-start gap-3 border-b border-kumo-line px-4 py-3 sm:px-5">
							<span className="mt-0.5 grid size-9 shrink-0 place-items-center rounded-lg bg-kumo-fill text-kumo-strong">
								<AttachmentIcon attachment={shown} size={20} />
							</span>
							<div className="min-w-0 flex-1">
								<Dialog.Title className="text-base font-semibold text-kumo-default [overflow-wrap:anywhere]">
									<BidiText text={shown.filename} />
								</Dialog.Title>
								<p className="mt-0.5 text-sm text-kumo-subtle">{attachmentFacts(shown)}</p>
							</div>
							<div className="flex shrink-0 items-center gap-1">
								<DownloadButton attachment={shown} download={download} />
								{close}
							</div>
						</div>
						<DownloadError download={download} />
						<div className="min-h-0 flex-1 bg-kumo-recessed">
							<AttachmentView key={shown.id} mailboxId={mailboxId} attachment={shown} download={download} />
						</div>
					</>
				)}
				{shown && !previewable && (
					<>
						<div className="absolute end-2 top-2">{close}</div>
						<FileDownloadCard
							attachment={shown}
							download={download}
							title={<Dialog.Title className="text-sm font-semibold">{shown.filename}</Dialog.Title>}
						/>
						{download.error && <p role="alert" className="mt-4 text-center text-sm text-kumo-danger">{download.error}</p>}
					</>
				)}
			</Dialog>
		</Dialog.Root>
	);
}
