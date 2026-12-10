import { useParams } from "react-router";
import { useListConversation } from "./list-conversation";
import EmailRow, { isUnread } from "~/components/EmailRow";
import { useSetConversationRead, useUpdateEmail } from "~/queries/emails";
import { useCurrentActor } from "~/queries/shell";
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

/** Where a hit lives, said when it is not plain inbox mail: a search finds drafts, sent and archived mail too. */
const PLACE: Partial<Record<string, string>> = { draft: "Draft", sent: "Sent", archive: "Archived", snoozed: "Later", spam: "Spam", suspicious: "Suspicious", trash: "Trash", outbox: "Outbox" };

/**
 * A row in a list that spans mailboxes. `showMailbox` names the mailbox (and the folder, when not the inbox) quietly at
 * the end of the sender line, so a row stays two lines.
 */
/** Open a row's conversation in the list's reading pane, marking it read the way a click on the row does. */
export function useOpenConversation() {
	const conversation = useListConversation();
	const { data } = useMailboxes();
	const { data: actor } = useCurrentActor();
	const mark = useSetConversationRead();
	const update = useUpdateEmail();
	return (mailboxId: string, folderId: string, email: Email) => {
		const shared = data?.some((box) => box.id === mailboxId && box.type === "SHARED");
		const conversationId = email.conversation_id ?? email.thread_id ?? email.id;
		const direct = folderId === "draft" || folderId === "outbox";
		conversation.open(mailboxId, folderId, email.id);
		if ((shared || actor?.mailbox === mailboxId) && isUnread(email) && !direct && folderId !== "sent") {
			if (email.thread_count && email.thread_count > 1) mark.mutate({ mailboxId, emailId: email.id, conversationId, folderId, read: true });
			else update.mutate({ mailboxId, id: email.id, data: { read: true } });
		}
	};
}

export function CrossMailboxRow({ email, mailboxId, folderId, showMailbox, listFolder, ...props }: Omit<ComponentProps<typeof EmailRow>, "onOpen" | "shared"> & {
	showMailbox?: boolean;
	/** The folder every row of this list lives in (Waiting on Them is sent mail): the tab says it, so no row repeats it. */
	listFolder?: string;
}) {
	const opened = useParams();
	const { data } = useMailboxes();
	const { data: actor } = useCurrentActor();
	const shared = data?.some((box) => box.id === mailboxId && box.type === "SHARED");
	const openConversation = useOpenConversation();
	const place = showMailbox && folderId !== listFolder ? PLACE[folderId] : undefined;
	// The person's own mailbox goes unsaid; a shared or teammate's mailbox, and a folder other than the inbox, are named.
	const box = showMailbox && mailboxId !== actor?.mailbox ? data?.find((entry) => entry.id === mailboxId)?.email ?? mailboxId : null;
	// A narrow row names the mailbox by its first part, so the person's name keeps the room.
	const [local, domain] = box?.split("@") ?? [];
	const where = (box || place) && <>
		{box && <bdi dir="ltr" className="min-w-0 truncate">{local}{domain && <span className="hidden @xl:inline">@{domain}</span>}</bdi>}
		{place && <span className={`min-w-0 truncate font-medium ${folderId === "draft" ? "text-kumo-danger" : "text-kumo-strong"}`}>{box && "· "}{place}</span>}
	</>;
	return <EmailRow {...props} email={email} mailboxId={mailboxId} folderId={folderId} shared={shared} current={opened.mailboxId === mailboxId && opened.conversationId === email.id} where={where || undefined} onOpen={() => openConversation(mailboxId, folderId, email)} />;
}
