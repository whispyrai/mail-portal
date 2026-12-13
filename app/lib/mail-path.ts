import { Folders } from "../../shared/folders.ts";

/** The list a folder's conversations read in, by the name its link carries (shared/lists.ts): one word per list. */
const LIST_OF_FOLDER: Partial<Record<string, string>> = {
	[Folders.INBOX]: "inbox", [Folders.SNOOZED]: "later", [Folders.ARCHIVE]: "done", [Folders.TRASH]: "trash", [Folders.JUNK]: "junk",
	[Folders.SENT]: "sent", [Folders.OUTBOX]: "sent", [Folders.DRAFT]: "drafts",
};
const FOLDER_OF_LIST: Partial<Record<string, string>> = { later: Folders.SNOOZED, done: Folders.ARCHIVE, trash: Folders.TRASH, junk: Folders.JUNK, sent: Folders.SENT, drafts: Folders.DRAFT };

/**
 * A list narrowed to one mailbox, or one conversation in it: `/done?mailbox=…`, `/done/<mailbox>/<folder>/<conversation>`.
 * Every list spans the person's mailboxes; `?mailbox=` narrows it. Anything else (a message to open) keeps `/mailbox/…`.
 */
export function mailboxPath(mailboxId: string, folder = "inbox", conversationId?: string | null) {
	const list = LIST_OF_FOLDER[folder];
	if (!list) return `/mailbox/${encodeURIComponent(mailboxId)}/${encodeURIComponent(folder)}${conversationId ? `/${encodeURIComponent(conversationId)}` : ""}`;
	return conversationId
		? `/${list}/${encodeURIComponent(mailboxId)}/${encodeURIComponent(folder)}/${encodeURIComponent(conversationId)}`
		: listPath(folder, mailboxId);
}

/** A folder's list across the person's mailboxes, or narrowed to `mailbox`. */
export function listPath(folder: string, mailbox?: string | null) {
	const list = LIST_OF_FOLDER[folder] ?? "inbox";
	return mailbox ? `/${list}?${new URLSearchParams({ mailbox })}` : `/${list}`;
}

/** The folder whose list a path shows (Done for /done…), or none. */
export const folderOfPath = (pathname: string) => FOLDER_OF_LIST[pathname.split("/")[1] ?? ""];

/** A search, kept to the mailbox it was started in when there is one. */
export function searchPath(query: string, mailbox?: string | null) {
	const params = new URLSearchParams({ ...(query.trim() ? { q: query.trim() } : {}), ...(mailbox ? { mailbox } : {}) });
	return params.size ? `/search?${params}` : "/search";
}

/** The mailbox a screen is narrowed to: a list or Search filtered to it. */
export function mailboxInView(pathname: string, search: URLSearchParams, routeMailbox?: string) {
	return (pathname.startsWith("/mailbox/") ? routeMailbox : search.get("mailbox")) ?? null;
}
