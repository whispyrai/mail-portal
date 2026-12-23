import { useQuery } from "@tanstack/react-query";
import { useEffect } from "react";
import { useNavigate, useParams } from "react-router";
import { ApiError } from "../../shared/api-request";
import { Folders } from "shared/folders";
import { conversationPath, listOfFolder } from "~/lib/mail-path";
import { fetchMailboxMessageLocation, MailboxMessageLocationApiError } from "~/services/mailbox-message-location";
import { useRun } from "~/queries/conversations";
import { useMailboxes } from "~/queries/mailboxes";
import { ErrorState } from "~/components/ui/ErrorState";
import { SkeletonRows } from "~/components/ui/SkeletonRows";
import NotFound from "./not-found";

/** A draft and a send on its way open as themselves; any other message opens its conversation, by the conversation's id. */
const BY_MESSAGE = new Set<string>([Folders.DRAFT, Folders.OUTBOX]);

/**
 * A link to one message (a notification, Team Health, a campaign copy) lands on its conversation where it is now, and
 * opening it reads it, as opening its row does.
 */
export default function OpenMessageRoute() {
	const { mailboxId = "", emailId = "" } = useParams();
	const query = useQuery({
		queryKey: ["message-link", mailboxId, emailId],
		queryFn: async ({ signal }) => {
			const { folderId, conversationId } = await fetchMailboxMessageLocation(mailboxId, emailId, { signal });
			const byMessage = BY_MESSAGE.has(folderId);
			return { path: conversationPath(listOfFolder(folderId), mailboxId, byMessage ? emailId : conversationId), unread: byMessage || folderId === Folders.SENT ? null : conversationId };
		},
		retry: false,
	});
	const run = useRun();
	const { data: boxes, isPending } = useMailboxes();
	const mine = boxes?.some((box) => box.id === mailboxId && box.mine !== false);
	const navigate = useNavigate();
	useEffect(() => {
		if (!query.data || isPending) return;
		const { path, unread } = query.data;
		const openBatch = unread && mine ? run({ command: { kind: "read", read: true }, rows: [{ mailboxId, row: { id: unread } }] }) : undefined;
		void navigate(path, { state: { openBatch }, replace: true });
	}, [query.data, isPending]);
	if (!query.isError) return <SkeletonRows count={3} label="Finding conversation" />;
	const error = query.error;
	if ((error instanceof ApiError || error instanceof MailboxMessageLocationApiError) && [403, 404].includes(error.status)) return <NotFound />;
	return <ErrorState title="Conversation Could Not Load" onRetry={() => void query.refetch()} retrying={query.isFetching} />;
}
