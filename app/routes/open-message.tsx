import { useQuery } from "@tanstack/react-query";
import { Navigate, useParams } from "react-router";
import { ApiError, apiRequest, mailboxPath as mailboxApiPath } from "../../shared/api-request";
import { Folders } from "shared/folders";
import { mailboxPath } from "~/lib/mail-path";
import { fetchMailboxMessageLocation, MailboxMessageLocationApiError } from "~/services/mailbox-message-location";
import { ErrorState } from "~/components/ui/ErrorState";
import { SkeletonRows } from "~/components/ui/SkeletonRows";
import NotFound from "./not-found";

/** The Inbox, drafts and the Outbox open a message; a mailbox's other folders open its conversation. */
const BY_MESSAGE = new Set<string>([Folders.INBOX, Folders.DRAFT, Folders.OUTBOX]);

export default function OpenMessageRoute() {
	const { mailboxId = "", emailId = "" } = useParams();
	const query = useQuery({
		queryKey: ["message-link", mailboxId, emailId],
		queryFn: async ({ signal }) => {
			const [{ folderId }, email] = await Promise.all([
				fetchMailboxMessageLocation(mailboxId, emailId, { signal }),
				apiRequest<{ thread_id: string | null; conversation_id?: string | null }>("GET", `${mailboxApiPath(mailboxId)}/emails/${encodeURIComponent(emailId)}`),
			]);
			return mailboxPath(mailboxId, folderId, BY_MESSAGE.has(folderId) ? emailId : email.conversation_id ?? email.thread_id ?? emailId);
		},
		retry: false,
	});
	if (query.isPending) return <SkeletonRows count={3} label="Finding conversation" />;
	if (query.isError) {
		const error = query.error;
		if ((error instanceof ApiError || error instanceof MailboxMessageLocationApiError) && [403, 404].includes(error.status)) return <NotFound />;
		return <ErrorState title="Conversation Could Not Open" onRetry={() => void query.refetch()} retrying={query.isFetching} />;
	}
	return <Navigate to={query.data} replace />;
}
