/** A mailbox's folder, or one conversation in it. A mailbox's Inbox is the one Inbox narrowed to it. */
export function mailboxPath(mailboxId: string, folder = "inbox", conversationId?: string | null) {
	if (folder === "inbox") {
		return conversationId ? `/inbox/${encodeURIComponent(mailboxId)}/inbox/${encodeURIComponent(conversationId)}` : `/inbox?${new URLSearchParams({ mailbox: mailboxId })}`;
	}
	return `/mailbox/${encodeURIComponent(mailboxId)}/${encodeURIComponent(folder)}${conversationId ? `/${encodeURIComponent(conversationId)}` : ""}`;
}

/** A search, kept to the mailbox it was started in when there is one. */
export function searchPath(query: string, mailbox?: string | null) {
	const params = new URLSearchParams({ ...(query.trim() ? { q: query.trim() } : {}), ...(mailbox ? { mailbox } : {}) });
	return params.size ? `/search?${params}` : "/search";
}

/** The mailbox a screen is narrowed to: one mailbox's folder, or the Inbox or Search filtered to it. */
export function mailboxInView(pathname: string, search: URLSearchParams, routeMailbox?: string) {
	return (pathname.startsWith("/mailbox/") ? routeMailbox : search.get("mailbox")) ?? null;
}
