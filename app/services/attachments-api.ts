import { get } from "./api.ts";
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

export const attachmentsApi = {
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
