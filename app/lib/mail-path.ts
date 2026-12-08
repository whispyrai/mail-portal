export function mailboxPath(mailboxId: string, folder = "inbox", conversationId?: string | null) {
	return `/mailbox/${encodeURIComponent(mailboxId)}/${encodeURIComponent(folder)}${conversationId ? `/${encodeURIComponent(conversationId)}` : ""}`;
}

export function searchPath(query: string) {
	return `/search?${new URLSearchParams({ q: query.trim() })}`;
}
