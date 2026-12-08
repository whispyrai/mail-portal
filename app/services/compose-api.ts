import type { AttachmentRef, Email, OutboundEnqueueResponse } from "~/types";
import { ApiError, post } from "./api-request.ts";

export const composeApi = {
	sendEmail: (mailboxId: string, email: unknown) =>
		post<OutboundEnqueueResponse>(`/api/v1/mailboxes/${mailboxId}/emails`, email),
	saveDraft: async (
		mailboxId: string,
		draft: {
			to?: string;
			cc?: string;
			bcc?: string;
			subject?: string;
			body: string;
			in_reply_to?: string;
			thread_id?: string;
			draft_id?: string;
			draft_version?: number;
			draft_create_key?: string;
			draft_save_key?: string;
			attachments?: AttachmentRef[];
		},
		) => {
			const response = await post<unknown>(
				`/api/v1/mailboxes/${mailboxId}/drafts`,
				draft,
			);
			if (
				response === null ||
				typeof response !== "object" ||
				!("attachment_save_scope" in response) ||
				typeof response.attachment_save_scope !== "string" ||
				!response.attachment_save_scope.trim()
			) {
				throw new ApiError(502, {
					error: "The saved draft attachment identity could not be confirmed.",
				});
			}
			return response as Email & {
				replayed?: boolean;
				attachment_save_scope: string;
			};
		},
	replyToEmail: (mailboxId: string, emailId: string, email: unknown) =>
		post<OutboundEnqueueResponse>(`/api/v1/mailboxes/${mailboxId}/emails/${emailId}/reply`, email),
	forwardEmail: (mailboxId: string, emailId: string, email: unknown) =>
		post<OutboundEnqueueResponse>(`/api/v1/mailboxes/${mailboxId}/emails/${emailId}/forward`, email),
};
