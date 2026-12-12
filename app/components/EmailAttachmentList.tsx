// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import { PaperclipIcon } from "@phosphor-icons/react";
import { useState } from "react";
import { previewTypeForAttachment } from "~/components/attachments/attachment-preview";
import { AttachmentIcon, AttachmentOpener, attachmentFacts, type PreviewAttachment } from "~/components/attachments/AttachmentPreview";
import AttachmentPreviewDialog from "~/components/attachments/AttachmentPreviewDialog";
import { getNonInlineAttachments } from "~/lib/utils";
import { attachmentsApi } from "~/services/attachments-api";
import type { Attachment } from "~/types";

interface EmailAttachmentListProps {
	mailboxId?: string;
	emailId: string;
	attachments?: Attachment[];
	className?: string;
	showHeading?: boolean;
}

/** A message's files. Each one opens a preview with Download inside it; on a phone a PDF opens in the device's own viewer. */
export default function EmailAttachmentList({
	mailboxId,
	emailId,
	attachments,
	className,
	showHeading = false,
}: EmailAttachmentListProps) {
	const [previewing, setPreviewing] = useState<PreviewAttachment | null>(null);
	if (!mailboxId) return null;

	const files = getNonInlineAttachments(attachments).map((attachment) => ({ ...attachment, emailId }));
	if (files.length === 0) return null;

	return (
		<div className={className}>
			{showHeading && (
				<div className="mb-2 flex items-center gap-2">
					<PaperclipIcon size={14} className="text-kumo-subtle" />
					<span className="text-sm font-medium text-kumo-default">
						{files.length} attachment{files.length !== 1 ? "s" : ""}
					</span>
				</div>
			)}
			<ul className="grid gap-2 sm:grid-cols-[repeat(auto-fill,minmax(15rem,1fr))]">
				{files.map((attachment) => (
					<li key={attachment.id} className="flex">
						<AttachmentOpener
							mailboxId={mailboxId}
							attachment={attachment}
							onPreview={() => setPreviewing(attachment)}
							className="flex w-full min-w-0 items-start gap-3 rounded-lg border border-kumo-line bg-kumo-base p-2.5 text-start transition-colors hover:bg-kumo-tint focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring"
						>
							<Thumbnail mailboxId={mailboxId} attachment={attachment} />
							<span className="min-w-0 flex-1">
								<span dir="auto" className="block text-sm font-medium text-kumo-default [overflow-wrap:anywhere]">
									{attachment.filename}
								</span>
								<span className="mt-0.5 block text-xs text-kumo-subtle">{attachmentFacts(attachment)}</span>
							</span>
						</AttachmentOpener>
					</li>
				))}
			</ul>
			<AttachmentPreviewDialog mailboxId={mailboxId} attachment={previewing} onClose={() => setPreviewing(null)} />
		</div>
	);
}

function Thumbnail({ mailboxId, attachment }: { mailboxId: string; attachment: PreviewAttachment }) {
	const [failed, setFailed] = useState(false);
	const box = "grid size-11 shrink-0 place-items-center overflow-hidden rounded-md bg-kumo-fill text-kumo-strong";
	if (previewTypeForAttachment(attachment.filename, attachment.mimetype) === "image" && !failed) {
		return (
			<span className={box}>
				<img
					src={attachmentsApi.attachmentDownloadUrl(mailboxId, attachment.emailId, attachment.id)}
					alt=""
					loading="lazy"
					onError={() => setFailed(true)}
					className="size-full object-cover"
				/>
			</span>
		);
	}
	return (
		<span className={box}>
			<AttachmentIcon attachment={attachment} size={20} />
		</span>
	);
}
