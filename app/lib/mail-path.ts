import { Folders, RETIRED_FOLDER_IDS } from "../../shared/folders.ts";

/**
 * The URL is the state: which list, which mailbox it is narrowed to, which conversation is open and what was searched.
 * One form per view, each segment the list's own name:
 *
 *   /:list                              ?mailbox=   a list over every mailbox, or the one it names
 *   /:list/:mailbox/:conversation       ?mailbox=   a conversation open over its list
 *   /search?q=                          ?mailbox=   a search, and /search/:mailbox/:conversation?q= one open over it
 *   /settings/:tab, /team/:tab          ?mailbox=   whose settings
 *   /mailbox/:mailbox/open/:message                 a link to one message (a notification), resolved to its conversation
 *
 * Anything else that once meant one of these redirects once, through `canonicalPath`.
 */
export const LISTS = ["inbox", "sent", "drafts", "done", "junk", "trash"] as const;
export type List = (typeof LISTS)[number];
export const isList = (value: unknown): value is List => LISTS.includes(value as List);

/** Each list's name on screen: its URL segment, capitalised. */
export const LIST_NAMES: Record<List, string> = {
	inbox: "Inbox", sent: "Sent", drafts: "Drafts", done: "Done", junk: "Junk", trash: "Trash",
};

export const SETTINGS_TABS = ["you", "notifications", "rules"] as const;
export const TEAM_TABS = ["people", "company-notes", "health", "quizzes"] as const;

export type MailView =
	| { view: List | "search"; mailbox: string | null; open: { mailbox: string; id: string } | null; query: string }
	| { view: "settings"; tab: (typeof SETTINGS_TABS)[number]; mailbox: string | null }
	| { view: "team"; tab: (typeof TEAM_TABS)[number]; quiz?: string; person?: string }
	| { view: "quizzes"; quiz?: string };

/** The list a message opens in: a place is its own list; a draft opens in Drafts and a send on its way in Sent. */
export function listOfFolder(folderId: string | null | undefined): List {
	if (folderId === Folders.DRAFT) return "drafts";
	if (folderId === Folders.OUTBOX) return "sent";
	return isList(folderId) ? folderId : "inbox";
}

const segment = encodeURIComponent;
const withQuery = (path: string, params: Record<string, string | null | undefined>) => {
	const query = new URLSearchParams(Object.entries(params).filter((entry): entry is [string, string] => Boolean(entry[1])));
	return query.size ? `${path}?${query}` : path;
};

/** The one URL of a view. */
export function pathOf(state: MailView): string {
	if (state.view === "settings") return withQuery(`/settings/${state.tab}`, { mailbox: state.mailbox });
	if (state.view === "team") return `/team/${state.tab}${state.quiz ? `/${segment(state.quiz)}${state.person ? `/${segment(state.person)}` : ""}` : ""}`;
	if (state.view === "quizzes") return state.quiz ? `/quizzes/${segment(state.quiz)}` : "/quizzes";
	const open = state.open ? `/${segment(state.open.mailbox)}/${segment(state.open.id)}` : "";
	return withQuery(`/${state.view}${open}`, { q: state.view === "search" ? state.query.trim() : null, mailbox: state.mailbox });
}

/** The view a URL shows, or null when it is not one of the canonical forms. */
export function viewOf(pathname: string, search: string | URLSearchParams = ""): MailView | null {
	const params = new URLSearchParams(search);
	const parts = pathname.split("/").slice(1).map((part) => { try { return decodeURIComponent(part); } catch { return part; } });
	if (parts.at(-1) === "" && parts.length > 1) parts.pop();
	const [view, ...rest] = parts;
	const mailbox = params.get("mailbox") || null;
	if (view === "settings") return rest.length === 1 && (SETTINGS_TABS as readonly string[]).includes(rest[0]) ? { view, tab: rest[0] as (typeof SETTINGS_TABS)[number], mailbox } : null;
	if (view === "quizzes" && rest.length <= 1) return rest.length ? { view, quiz: rest[0] } : { view };
	if (view === "team" && rest[0] === "quizzes" && rest.length >= 2 && rest.length <= 3) {
		return { view, tab: "quizzes", quiz: rest[1], ...(rest[2] ? { person: rest[2] } : {}) };
	}
	if (view === "team") return rest.length === 1 && (TEAM_TABS as readonly string[]).includes(rest[0]) ? { view, tab: rest[0] as (typeof TEAM_TABS)[number] } : null;
	if (!isList(view) && view !== "search") return null;
	if (rest.length !== 0 && rest.length !== 2) return null;
	if (rest.some((part) => !part)) return null;
	return { view, mailbox, open: rest.length === 2 ? { mailbox: rest[0], id: rest[1] } : null, query: view === "search" ? (params.get("q") ?? "").trim() : "" };
}

/** A list, over every mailbox or narrowed to one. */
export const listPath = (list: List, mailbox?: string | null) => pathOf({ view: list, mailbox: mailbox ?? null, open: null, query: "" });

/** A conversation (or a draft, or a send on its way, by its message id) open over its list, keeping the list's scope. */
export const conversationPath = (list: List | "search", mailboxId: string, id: string, scope?: { mailbox?: string | null; query?: string }) =>
	pathOf({ view: list, mailbox: scope?.mailbox ?? null, open: { mailbox: mailboxId, id }, query: scope?.query ?? "" });

/** A search, kept to the mailbox it was started in when there is one. */
export const searchPath = (query: string, mailbox?: string | null) => pathOf({ view: "search", mailbox: mailbox ?? null, open: null, query });

export const quizPath = (quiz?: string) => pathOf({ view: "quizzes", quiz });
export const teamQuizPath = (quiz?: string, person?: string) => pathOf({ view: "team", tab: "quizzes", quiz, person });

/** A link to one message: it lands on the message's conversation wherever that is now. */
export const messagePath = (mailboxId: string, emailId: string) => `/mailbox/${segment(mailboxId)}/open/${segment(emailId)}`;

/** The mailbox the screen is narrowed to. */
export const scopeOf = (search: string | URLSearchParams) => new URLSearchParams(search).get("mailbox") || null;

/** The same list or search over another mailbox (every one with null); anywhere else, that mailbox's Inbox. */
export function narrowedPath(pathname: string, search: string, mailbox: string | null): string {
	const view = viewOf(pathname, search);
	if (!view || !("open" in view)) return listPath("inbox", mailbox);
	// The open conversation may not be in the mailbox picked, and the ticked rows are the old list's.
	const url = new URL(pathOf({ ...view, mailbox, open: null }), "https://mail.invalid");
	for (const [key, value] of new URLSearchParams(search)) if (!["mailbox", "q", "sel"].includes(key)) url.searchParams.set(key, value);
	return url.pathname + url.search;
}

/** The list a path shows (Inbox for /inbox/…), or null off the lists. */
export const listOfPath = (pathname: string): List | null => {
	const first = pathname.split("/")[1];
	return isList(first) ? first : null;
};

/** What the old place ids, folder segments and list names meant, in today's names. */
const OLD_LIST: Record<string, List | "search"> = {
	...RETIRED_FOLDER_IDS,
	inbox: "inbox", sent: "sent", outbox: "sent", sending: "sent", drafts: "drafts", draft: "drafts",
	done: "done", junk: "junk", trash: "trash", search: "search",
	today: "inbox", meaning: "inbox", mailboxes: "inbox",
};
const OLD_TEAM: Record<string, (typeof TEAM_TABS)[number]> = { company: "company-notes", "shared-mailboxes": "people", "ai-usage": "health", alerts: "health", activity: "health" };
const OLD_SETTINGS: Record<string, (typeof SETTINGS_TABS)[number]> = { settings: "you", automations: "rules", rules: "rules" };

/**
 * Where an old link goes now, in one step: the canonical URL for any form this app ever linked, or null when the URL is
 * already canonical (or is not a mail URL at all). Query parameters other than the state ride along.
 */
export function canonicalPath(pathname: string, search: string | URLSearchParams = ""): string | null {
	const params = new URLSearchParams(search);
	if (viewOf(pathname, params)) {
		// One form for an empty scope or search: no `?mailbox=` or `?q=` with nothing in it.
		const bare = [...params].some(([key, value]) => (key === "mailbox" || key === "q") && !value);
		if (!bare) return null;
		for (const key of ["mailbox", "q"]) if (!params.get(key)) params.delete(key);
		return params.size ? `${pathname}?${params}` : pathname;
	}
	const parts = pathname.split("/").slice(1).filter(Boolean).map((part) => { try { return decodeURIComponent(part); } catch { return part; } });
	const keep = (path: string, drop: string[] = []) => {
		const url = new URL(path, "https://mail.invalid");
		for (const [key, value] of params) if (!drop.includes(key) && !url.searchParams.has(key) && value) url.searchParams.set(key, value);
		return url.pathname + url.search;
	};
	const [first, ...rest] = parts;
	if (!first) return keep("/inbox");
	if (first === "quizzes" && rest.length === 2 && ["take", "result"].includes(rest[1])) return keep(quizPath(rest[0]));
	if (first === "settings") return rest.length <= 1 ? keep("/settings/you") : null;
	if (first === "team") return rest.length <= 1 ? keep(`/team/${OLD_TEAM[rest[0] ?? ""] ?? "people"}`) : null;
	// /mailbox/:id[/emails/:folder | /:folder[/:conversation]]: a mailbox was once its own tree of folders.
	if (first === "mailbox" && rest[0]) {
		const [mailbox, folder, third] = rest;
		if (folder === "open") return null;
		if (folder === "emails") {
			const email = params.get("email");
			return email ? messagePath(mailbox, email) : keep(listPath(OLD_LIST[third ?? ""] === "search" ? "inbox" : (OLD_LIST[third ?? ""] ?? "inbox") as List, mailbox), ["email"]);
		}
		if (folder && OLD_SETTINGS[folder]) return keep(pathOf({ view: "settings", tab: OLD_SETTINGS[folder], mailbox }));
		if (folder === "people" || folder === "search") return keep("/search");
		if (folder === "attachments") return keep("/search?tab=files");
		const list = OLD_LIST[folder ?? "inbox"];
		if (!list || list === "search") return keep(listPath("inbox", mailbox));
		return keep(third ? conversationPath(list, mailbox, third, { mailbox: params.get("mailbox") }) : listPath(list, mailbox));
	}
	const list = OLD_LIST[first];
	if (!list) return null;
	// /:list/:mailbox — the list narrowed to it.
	if (rest.length === 1) return keep(list === "search" ? searchPath(params.get("q") ?? "", rest[0]) : listPath(list, rest[0]));
	// /:list/:mailbox/:folder/:conversation — the folder segment is gone; a draft or a send on its way names its list.
	if (rest.length === 3) {
		const [mailbox, folder, id] = rest;
		const opened = list === "search" ? "search" : folder === Folders.DRAFT ? "drafts" : folder === Folders.OUTBOX ? "sent" : list;
		return keep(conversationPath(opened, mailbox, id, { mailbox: params.get("mailbox"), query: params.get("q") ?? "" }));
	}
	// An old list name in a canonical shape (/archive, /spam/:mailbox/:conversation).
	if (list !== first && (rest.length === 0 || rest.length === 2)) return keep(`/${list}${rest.length ? `/${rest.map(segment).join("/")}` : ""}`);
	return null;
}
