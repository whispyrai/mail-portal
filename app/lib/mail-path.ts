/** A mailbox's folder, or one conversation in it. A mailbox's Inbox is the one Inbox narrowed to it. */
export function mailboxPath(mailboxId: string, folder = "inbox", conversationId?: string | null) {
	if (folder === "inbox") {
		return conversationId ? `/inbox/${encodeURIComponent(mailboxId)}/inbox/${encodeURIComponent(conversationId)}` : `/inbox?${new URLSearchParams({ mailbox: mailboxId })}`;
	}
	return `/mailbox/${encodeURIComponent(mailboxId)}/${encodeURIComponent(folder)}${conversationId ? `/${encodeURIComponent(conversationId)}` : ""}`;
}

export function searchPath(query: string) {
	return `/search?${new URLSearchParams({ q: query.trim() })}`;
}
