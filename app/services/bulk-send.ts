import { apiRequest, mailboxPath } from "../../shared/api-request.ts";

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
export type BulkProgress = {
	status: "preparing" | "queued" | "running" | "done" | "failed" | "cancelled";
	total: number;
	cursor: number;
	sent: number;
	/** Sent copies with mail back from that person since; counted in `sent` too. */
	replied: number;
	queued: number;
	unconfirmed: number;
	retryable: { id: string; email: string }[];
	/** 25 to a page, in the order of the list they were sent from. */
	recipients: { emailId: string; email: string; status: string }[];
	failed: number;
	enqueued?: number;
	errors?: { email: string; error: string }[];
	ratePerSecond: number;
	/** When every queued recipient will have gone out at the configured SES rate. */
	etaAt: string | null;
	/** SES asked this mailbox to wait; sending resumes on its own then. */
	pausedUntil: string | null;
	finishedAt: string | null;
};

const path = (id: string) => `/api/v1/mailboxes/${encodeURIComponent(id)}/bulk`;
const operation = (mailbox: string, id: string) => `${mailboxPath(mailbox)}/bulk/operations/${encodeURIComponent(id)}`;

export const bulkSend = {
	firstLines: (mailbox: string, message: string, recipients: { email: string; name?: string }[]) =>
		apiRequest<{ lines: { email: string; line: string | null }[] }>("POST", `${path(mailbox)}/first-lines`, { message, recipients }),
	recover: (mailbox: string, id: string) => apiRequest<Reserved | Admitted>("GET", operation(mailbox, id)),
	retry: (mailbox: string, id: string) => apiRequest<void>("POST", `${mailboxPath(mailbox)}/outbound-deliveries/${encodeURIComponent(id)}/retry`, {}),
	progress: (mailbox: string, jobId: string, page: number) => apiRequest<BulkProgress>("GET", `${mailboxPath(mailbox)}/bulk/${encodeURIComponent(jobId)}?page=${page}`),
	cancelReservation: (mailbox: string, id: string) => apiRequest<{ status: "cancelled" } | { status: "admitted"; jobId: string }>("DELETE", `${mailboxPath(mailbox)}/bulk/operations/${encodeURIComponent(id)}/reservation`),
	submit: async (mailbox: string, request: BulkRequest) => {
		const reservation = await apiRequest<Reserved | Admitted>("POST", `${mailboxPath(mailbox)}/bulk/operations/${encodeURIComponent(request.operationId)}/reserve`, request);
		if ("jobId" in reservation) return reservation;
		return apiRequest<Admitted>("POST", path(mailbox), request);
	},
};
