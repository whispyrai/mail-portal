import { apiRequest, mailboxPath } from "../../shared/api-request.ts";

export type BulkRequest = {
	operationId: string;
	subject: string;
	text: string;
	recipients: Record<string, string>[];
	attachmentUploadIds: string[];
};
type Admitted = { state: "admitted"; jobId: string; total: number };
type Reserved = { state: "reserved"; expiresAt: string };
export type BulkProgress = {
	status: "preparing" | "queued" | "running" | "done" | "failed" | "cancelled";
	total: number;
	processed: number;
	sent: number;
	failed: number;
	enqueued?: number;
	errors?: { email: string; error: string }[];
};

const path = (id: string) => `${mailboxPath(id)}/bulk`;
const operation = (mailbox: string, id: string) => `${mailboxPath(mailbox)}/bulk/operations/${encodeURIComponent(id)}`;

export const bulkSend = {
	recover: (mailbox: string, id: string) => apiRequest<Reserved | Admitted>("GET", operation(mailbox, id)),
	progress: (mailbox: string, jobId: string) => apiRequest<BulkProgress>("GET", `${mailboxPath(mailbox)}/bulk/${encodeURIComponent(jobId)}`),
	cancelReservation: (mailbox: string, id: string) => apiRequest<{ status: "cancelled" } | { status: "admitted"; jobId: string }>("DELETE", `${mailboxPath(mailbox)}/bulk/operations/${encodeURIComponent(id)}/reservation`),
	submit: async (mailbox: string, request: BulkRequest) => {
		const reservation = await apiRequest<Reserved | Admitted>("POST", `${mailboxPath(mailbox)}/bulk/operations/${encodeURIComponent(request.operationId)}/reserve`, request);
		if ("jobId" in reservation) return reservation;
		return apiRequest<Admitted>("POST", path(mailbox), request);
	},
};
