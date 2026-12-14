import { useQuery } from "@tanstack/react-query";
import { Navigate, useParams } from "react-router";
import { ApiError } from "../../shared/api-request";
import { Folders } from "shared/folders";
import { conversationPath, listOfFolder } from "~/lib/mail-path";
import { fetchMailboxMessageLocation, MailboxMessageLocationApiError } from "~/services/mailbox-message-location";
import { ErrorState } from "~/components/ui/ErrorState";
import { SkeletonRows } from "~/components/ui/SkeletonRows";
import NotFound from "./not-found";

/** A draft and a send on its way open as themselves; any other message opens its conversation, by the conversation's id. */
const BY_MESSAGE = new Set<string>([Folders.DRAFT, Folders.OUTBOX]);

/** A link to one message (a notification, Team Health, a campaign copy) lands on its conversation where it is now. */
export default function OpenMessageRoute() {
	const { mailboxId = "", emailId = "" } = useParams();
	const query = useQuery({
		queryKey: ["message-link", mailboxId, emailId],
		queryFn: async ({ signal }) => {
			const { folderId, conversationId } = await fetchMailboxMessageLocation(mailboxId, emailId, { signal });
			return conversationPath(listOfFolder(folderId), mailboxId, BY_MESSAGE.has(folderId) ? emailId : conversationId);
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
