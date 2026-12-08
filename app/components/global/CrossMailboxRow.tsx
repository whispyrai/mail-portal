import { useNavigate } from "react-router";
import EmailRow, { isUnread } from "~/components/EmailRow";
import { mailboxPath } from "~/lib/mail-path";
import { useSetConversationRead, useUpdateEmail } from "~/queries/emails";
import { useMailboxes } from "~/queries/mailboxes";
import type { Email, LabelColor } from "~/types";
import type { ConversationListRow } from "../../../shared/conversation";
import type { ComponentProps } from "react";

export function asEmail(row: ConversationListRow): Email {
	return {
		...row,
		subject: row.subject ?? "",
		sender: row.sender ?? "",
		recipient: row.recipient ?? "",
		date: row.date ?? "",
		labels: row.labels.map((label) => ({ ...label, color: label.color as LabelColor })),
	};
}

export function CrossMailboxRow({ email, mailboxId, folderId, ...props }: Omit<ComponentProps<typeof EmailRow>, "onOpen" | "shared">) {
	const navigate = useNavigate();
	const { data } = useMailboxes();
	const shared = data?.some((box) => box.id === mailboxId && box.type === "SHARED");
	const mark = useSetConversationRead();
	const update = useUpdateEmail();
	function open() {
		const conversationId = email.conversation_id ?? email.thread_id ?? email.id;
		const direct = folderId === "draft" || folderId === "outbox";
		navigate(mailboxPath(mailboxId, folderId, direct ? email.id : conversationId));
		if (isUnread(email) && !direct && folderId !== "sent") {
			if (email.thread_count && email.thread_count > 1) mark.mutate({ mailboxId, emailId: email.id, conversationId, folderId, read: true });
			else update.mutate({ mailboxId, id: email.id, data: { read: true } });
		}
	}
	return <EmailRow {...props} email={email} mailboxId={mailboxId} folderId={folderId} shared={shared} onOpen={open} />;
}
