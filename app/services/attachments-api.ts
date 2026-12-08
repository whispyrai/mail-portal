import { ApiError, get } from "./api-request.ts";
import { decodeMailboxAttachmentCursor } from "../../shared/mailbox-attachments.ts";
import {
	MailboxAttachmentResponseError,
	parseMailboxAttachmentItem,
	parseMailboxAttachmentPage,
} from "./mailbox-attachment-response.ts";
import type { AttachmentKind } from "~/types";

export interface MailboxAttachmentListRequest {
	limit?: number;
	q?: string;
	kind?: AttachmentKind | "";
	folder?: string;
	cursor?: string | null;
}

const attachmentDownloadUrl = (mailboxId: string, emailId: string, attachmentId: string) =>
		`/api/v1/mailboxes/${encodeURIComponent(mailboxId)}/emails/${encodeURIComponent(emailId)}/attachments/${encodeURIComponent(attachmentId)}`;

export const attachmentsApi = {
	attachmentDownloadUrl,
	getAttachment: (
		mailboxId: string,
		emailId: string,
		attachmentId: string,
		opts?: { signal?: AbortSignal },
	) => get<Blob>(
		attachmentDownloadUrl(mailboxId, emailId, attachmentId),
		{ responseType: "blob", signal: opts?.signal },
	),
	// Upload a file to immutable staging under its browser-owned retry identity.
	// Raw-body PUT (not the JSON helper) with no artificial timeout, since large
	// files on slow links can exceed the default request timeout.
	uploadAttachment: async (
		mailboxId: string,
		uploadId: string,
		file: File,
		signal?: AbortSignal,
	): Promise<{
		uploadId: string;
		filename: string;
		mimetype: string;
		size: number;
		replayed: boolean;
	}> => {
		const params = new URLSearchParams({
			filename: file.name,
			type: file.type || "application/octet-stream",
		});
		const res = await fetch(
			`/api/v1/mailboxes/${encodeURIComponent(mailboxId)}/attachment-uploads/${encodeURIComponent(uploadId)}?${params.toString()}`,
			{
				method: "PUT",
				body: file,
				signal,
				headers: { "Content-Type": file.type || "application/octet-stream" },
			},
		);
		if (!res.ok) {
			const body = await res.json().catch(() => ({}));
			throw new ApiError(res.status, body as Record<string, unknown>);
		}
		const body: unknown = await res.json().catch(() => null);
		if (
			!body ||
			typeof body !== "object" ||
			!("uploadId" in body) || body.uploadId !== uploadId ||
			!("filename" in body) || typeof body.filename !== "string" || !body.filename ||
			!("mimetype" in body) || typeof body.mimetype !== "string" || !body.mimetype ||
			!("size" in body) || body.size !== file.size ||
			!("replayed" in body) || typeof body.replayed !== "boolean"
		) {
			throw new ApiError(502, {
				error: "The attachment upload response could not be confirmed.",
			});
		}
		return body as {
			uploadId: string;
			filename: string;
			mimetype: string;
			size: number;
			replayed: boolean;
		};
	},
	listMailboxAttachments: (
		mailboxId: string,
		input: MailboxAttachmentListRequest,
		opts?: { signal?: AbortSignal },
	) => {
		const params: Record<string, string> = {};
		if (input.limit !== undefined) params.limit = String(input.limit);
		if (input.q) params.q = input.q;
		if (input.kind) params.kind = input.kind;
		if (input.folder) params.folder = input.folder;
		if (input.cursor) params.cursor = input.cursor;
		return get<unknown>(
			`/api/v1/mailboxes/${encodeURIComponent(mailboxId)}/attachments`,
			{ params, signal: opts?.signal },
		).then((value) => {
			const page = parseMailboxAttachmentPage(value, input.limit ?? 25);
			if (page.nextCursor) {
				try {
					decodeMailboxAttachmentCursor(page.nextCursor, {
						q: input.q?.trim().normalize("NFC") || null,
						kind: input.kind || null,
						folder: input.folder?.trim() || null,
					});
				} catch {
					throw new MailboxAttachmentResponseError();
				}
			}
			return page;
		});
	},
	getMailboxAttachment: (
		mailboxId: string,
		attachmentId: string,
		opts?: { signal?: AbortSignal },
	) => get<unknown>(
		`/api/v1/mailboxes/${encodeURIComponent(mailboxId)}/attachments/${encodeURIComponent(attachmentId)}`,
		{ signal: opts?.signal },
	).then(parseMailboxAttachmentItem),
};
