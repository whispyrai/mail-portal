import { isMailboxAttachmentPreviewable } from "../../../shared/mailbox-attachments.ts";

export type AttachmentPreviewType = "image" | "pdf";

export function previewTypeForAttachment(
	filename: string,
	mimetype: string,
): AttachmentPreviewType | null {
	if (!isMailboxAttachmentPreviewable(filename, mimetype)) return null;
	const normalizedMime = mimetype.split(";", 1)[0]!.trim().toLowerCase();
	return normalizedMime === "application/pdf" ? "pdf" : "image";
}

/** The file's type as people name it ("PDF", "DOCX"), read from its extension. */
export function fileTypeLabel(filename: string): string | null {
	return filename.match(/\.([a-z0-9]{1,8})$/i)?.[1]?.toUpperCase() ?? null;
}

interface ObjectUrlApi {
	createObjectURL(blob: Blob): string;
	revokeObjectURL(url: string): void;
}

export interface ObjectUrlLease {
	url: string;
	revoke(): void;
}

export function createObjectUrlLease(
	blob: Blob,
	urlApi: ObjectUrlApi = URL,
): ObjectUrlLease {
	const url = urlApi.createObjectURL(blob);
	let revoked = false;
	return {
		url,
		revoke() {
			if (revoked) return;
			revoked = true;
			urlApi.revokeObjectURL(url);
		},
	};
}
