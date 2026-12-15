import { apiRequest, mailboxPath } from "../../shared/api-request.ts";
import type { CampaignRecipientPage } from "../../shared/campaign.ts";

export type BulkRequest = {
	operationId: string;
	subject: string;
	displaySubject?: string;
	html: string;
	recipients: Record<string, string>[];
	attachmentUploadIds: string[];
};
type Admitted = { state: "admitted"; jobId: string; total: number };
type Reserved = { state: "reserved"; expiresAt: string };

const path = (id: string) => `/api/v1/mailboxes/${encodeURIComponent(id)}/bulk`;
const operation = (mailbox: string, id: string) => `${mailboxPath(mailbox)}/bulk/operations/${encodeURIComponent(id)}`;

export const bulkSend = {
	firstLines: (mailbox: string, message: string, recipients: { email: string; name?: string }[]) =>
		apiRequest<{ lines: { email: string; line: string | null }[] }>("POST", `${path(mailbox)}/first-lines`, { message, recipients }),
	recover: (mailbox: string, id: string) => apiRequest<Reserved | Admitted>("GET", operation(mailbox, id)),
	/** Who it went to, 25 to a page in the order of the list they were sent from; how far it got is its operation's. */
	recipients: (mailbox: string, jobId: string, page: number) => apiRequest<CampaignRecipientPage>("GET", `${mailboxPath(mailbox)}/bulk/${encodeURIComponent(jobId)}?page=${page}`),
	cancelReservation: (mailbox: string, id: string) => apiRequest<{ status: "cancelled" } | { status: "admitted"; jobId: string }>("DELETE", `${mailboxPath(mailbox)}/bulk/operations/${encodeURIComponent(id)}/reservation`),
	submit: async (mailbox: string, request: BulkRequest) => {
		const reservation = await apiRequest<Reserved | Admitted>("POST", `${mailboxPath(mailbox)}/bulk/operations/${encodeURIComponent(request.operationId)}/reserve`, request);
		if ("jobId" in reservation) return reservation;
		return apiRequest<Admitted>("POST", path(mailbox), request);
	},
};
