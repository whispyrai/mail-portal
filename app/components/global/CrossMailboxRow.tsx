import { useParams } from "react-router";
import { useListConversation } from "./list-conversation";
import EmailRow, { isUnread } from "~/components/EmailRow";
import { conversationIdOf, useRun } from "~/queries/conversations";
import { useCurrentActor } from "~/queries/shell";
import { useMailboxes } from "~/queries/mailboxes";
import type { Email } from "~/types";
import type { ComponentProps } from "react";

/**
 * Where a hit lives, said when it is not plain inbox mail (a search finds Done, Later, drafts and sent mail too): its
 * conversation's place, or else the kind of message shown.
 */
const WHERE: Partial<Record<string, string>> = { later: "Later", done: "Done", junk: "Junk", trash: "Trash", draft: "Draft", sent: "Sent", outbox: "Sending" };

/**
 * A row in a list that spans mailboxes. `showMailbox` names the mailbox (and the folder, when not the inbox) quietly at
 * the end of the sender line, so a row stays two lines.
 */
/** Open a row's conversation in the list's reading pane, marking it read the way a click on the row does. */
export function useOpenConversation() {
	const conversation = useListConversation();
	const { data } = useMailboxes();
	const { data: actor } = useCurrentActor();
	const run = useRun();
	return (mailboxId: string, folderId: string, email: Email) => {
		const shared = data?.some((box) => box.id === mailboxId && box.type === "SHARED");
		const direct = folderId === "draft" || folderId === "outbox";
		// Opening reads the conversation; its batch rides along so Undo of what the person does next takes the read back too.
		const opened = (shared || actor?.mailbox === mailboxId) && isUnread(email) && !direct && folderId !== "sent"
			? run({ command: { kind: "read", read: true }, rows: [{ mailboxId, row: email }] })
			: undefined;
		conversation.open(mailboxId, folderId, direct ? email.id : conversationIdOf(email), opened);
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
	const place = showMailbox && folderId !== listFolder ? WHERE[email.place && email.place !== "inbox" ? email.place : folderId] : undefined;
	// The person's own mailbox goes unsaid; a shared or teammate's mailbox, and a folder other than the inbox, are named.
	// A message that reached several mailboxes names each one it reached.
	const reached = email.copies && email.copies.length > 1 ? email.copies.map((copy) => copy.mailboxId) : mailboxId !== actor?.mailbox ? [mailboxId] : [];
	const boxes = showMailbox ? reached.map((id) => data?.find((entry) => entry.id === id)?.email ?? id) : [];
	const where = (boxes.length > 0 || place) && <>
		{boxes.length > 0 && <bdi dir="ltr" className="min-w-0 truncate">{boxes.map((box, index) => {
			// A narrow row names a mailbox by its first part, so the person's name keeps the room.
			const [local, domain] = box.split("@");
			return <span key={box}>{index > 0 && " · "}{local}{domain && <span className="hidden @xl:inline">@{domain}</span>}</span>;
		})}</bdi>}
		{place && <span className={`min-w-0 truncate font-medium ${folderId === "draft" ? "text-kumo-danger" : "text-kumo-strong"}`}>{boxes.length > 0 && "· "}{place}</span>}
	</>;
	return <EmailRow {...props} email={email} mailboxId={mailboxId} folderId={folderId} shared={shared} current={opened.mailboxId === mailboxId && opened.conversationId === conversationIdOf(email)} where={where || undefined} onOpen={() => openConversation(mailboxId, folderId, email)} />;
}
