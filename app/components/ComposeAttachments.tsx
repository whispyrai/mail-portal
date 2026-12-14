// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import {
	PaperclipIcon,
	FileIcon,
	ImageIcon,
	XIcon,
	CircleNotchIcon,
	WarningCircleIcon,
} from "@phosphor-icons/react";
import { Button, Tooltip } from "@cloudflare/kumo";
import { useRef } from "react";
import { useConfirm } from "~/components/ui/Confirm";
import { formatBytes } from "~/lib/utils";
import type { ComposeAttachment } from "~/hooks/useAttachments";
import { bodyReferencesInlineAttachment } from "~/lib/compose-attachment-policy";
import { BidiText } from "~/components/ui/BidiText";
import { Hint } from "~/components/ui/Hint";

interface ComposeAttachmentsProps {
	attachments: ComposeAttachment[];
	bodyHtml: string;
	onRemove: (localId: string) => void;
	onRetry: (localId: string) => void;
	disabled?: boolean;
}

/** The paperclip in the composer's foot: opens the file chooser and hands the files over. */
export function AttachButton({ onAddFiles, disabled = false }: { onAddFiles: (files: FileList) => void; disabled?: boolean }) {
	const inputRef = useRef<HTMLInputElement>(null);
	return (
		<>
			<Tooltip content="Attach files" asChild>
				<Button
					type="button"
					variant="ghost"
					shape="square"
					size="sm"
					icon={<PaperclipIcon size={16} />}
					aria-label="Attach files"
					onClick={() => inputRef.current?.click()}
					disabled={disabled}
				/>
			</Tooltip>
			<input
				ref={inputRef}
				type="file"
				multiple
				disabled={disabled}
				className="hidden"
				aria-label="Choose files to attach"
				onChange={(e) => {
					if (!disabled && e.target.files && e.target.files.length > 0) onAddFiles(e.target.files);
					// Reset so picking the same file again still fires onChange.
					e.target.value = "";
				}}
			/>
		</>
	);
}

/** The files on this message: one chip each, with upload progress, the problem when there is one, and Remove. */
export default function ComposeAttachments({
	attachments,
	bodyHtml,
	onRemove,
	onRetry,
	disabled = false,
}: ComposeAttachmentsProps) {
	const ask = useConfirm();
	if (attachments.length === 0) return null;

	return (
		<div aria-live="polite">
			{(
				<div className="flex min-w-0 flex-wrap gap-2" role="list" aria-label="Attachments">
					{attachments.map((a) => {
						const hasReference = Boolean(a.uploadId) !== Boolean(a.existing);
						const isError = a.status === "error" || a.status === "rejected";
						const hasIssue = isError || (a.status === "ready" && !hasReference);
						const isUploading = a.status === "uploading";
						const isInline = a.disposition === "inline";
						const isEmbedded =
							isInline && bodyReferencesInlineAttachment(bodyHtml, a.contentId);
						const inlineCopy = isInline && isEmbedded ? "In the message" : null;
						const issueCopy = isError
							? a.error || (a.status === "rejected" ? "This file was rejected." : "Upload failed.")
							: !hasReference
								? "Upload this file again."
								: null;
						return (
							<div
								key={a.localId}
								role="listitem"
								className={`flex min-w-0 max-w-full flex-wrap items-center gap-2 rounded-md border px-3 py-2 text-sm ${
									hasIssue ? "border-kumo-danger/40 bg-kumo-danger-tint" : "border-kumo-line"
								}`}
							>
								{isUploading ? (
									<CircleNotchIcon size={16} className="text-kumo-subtle shrink-0 animate-spin motion-reduce:animate-none" />
								) : hasIssue ? (
									<WarningCircleIcon size={16} className="text-kumo-danger shrink-0" />
								) : isInline ? (
									<ImageIcon size={16} className="text-kumo-subtle shrink-0" />
								) : (
									<FileIcon size={16} className="text-kumo-subtle shrink-0" />
								)}
								<Hint content={a.filename}>
								{/* A name uses the room it has; only a name wider than the composer is cut. */}
								<span
									className={`min-w-0 truncate font-medium ${
										hasIssue ? "text-kumo-danger" : "text-kumo-default"
									}`}
								>
									<BidiText text={a.filename} />
								</span>
								</Hint>
								<span
									role={hasIssue ? "alert" : undefined}
									className={hasIssue ? "min-w-[12rem] flex-1 break-words text-kumo-danger" : "text-kumo-subtle"}
								>
									{hasIssue
										? issueCopy
										: isUploading
											? "Uploading…"
											: inlineCopy || formatBytes(a.size)}
								</span>
								{hasIssue && a.file && (
									<button
										type="button"
										onClick={() => onRetry(a.localId)}
										aria-label={`Retry ${a.filename}`}
										disabled={disabled}
										className="shrink-0 rounded px-2 font-semibold text-kumo-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-brand disabled:cursor-not-allowed disabled:opacity-50"
									>
										Retry
									</button>
								)}
								<button
									type="button"
									onClick={() =>
										isEmbedded
											? ask({
													title: "Remove Image?",
													description: "It also comes out of the message body.",
													confirmLabel: "Remove",
													destructive: true,
													action: () => onRemove(a.localId),
												})
											: onRemove(a.localId)
									}
									aria-label={`Remove ${a.filename}`}
									disabled={disabled}
									className="flex shrink-0 items-center gap-1 rounded px-2 text-kumo-subtle hover:text-kumo-default focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-brand disabled:cursor-not-allowed disabled:opacity-50"
								>
									<XIcon size={14} />
									<span>Remove</span>
								</button>
							</div>
						);
					})}
				</div>
			)}
		</div>
	);
}
