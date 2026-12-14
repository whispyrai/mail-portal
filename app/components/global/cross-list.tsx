import { UsersIcon } from "@phosphor-icons/react";
import { lazy, Suspense, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useLocation, useNavigate, useParams } from "react-router";
import { Folders, getFolderDisplayName, listOfPlace } from "shared/folders";
import { ACTIONS, actionsFor, commandOf, whereOf, type ActionId } from "~/lib/conversation-actions";
import { actionOfCommand } from "~/lib/commands";
import { isUnread, type RowAction } from "~/components/EmailRow";
import { MAIL_COMMAND_EVENT } from "~/components/MailKeyboardController";
import { useUIStore } from "~/hooks/useUIStore";
import type { MailCommand } from "~/lib/mail-keyboard";
import { similarKey, type SimilarScope } from "~/lib/similar-mail";
import { ruleSelection } from "~/lib/rule-selection";
import { laterDone, takePickedLater } from "~/lib/later-time";
import { useRun } from "~/queries/conversations";
import { hitKey, type Hit } from "~/queries/lists";
import type { Email } from "~/types";
import { listKey } from "./list-conversation";

const LaterDialog = lazy(() => import("~/components/LaterDialog"));
const SelectSimilarSheet = lazy(() => import("~/components/SelectSimilarSheet"));

const SELECTION_STORAGE = "mail-portal:selections";
type StoredSelection = { token: string; list: string; ids: string[] };
const kept = new Map<string, { list: string; ids: ReadonlySet<string> }>();
const listeners = new Set<() => void>();
const NONE: ReadonlySet<string> = new Set();
const subscribe = (listener: () => void) => {
	listeners.add(listener);
	return () => void listeners.delete(listener);
};

function storedSelections(): StoredSelection[] {
	try { return JSON.parse(localStorage.getItem(SELECTION_STORAGE) ?? "[]"); }
	catch { return []; }
}

function selectedByToken(list: string, token: string | null) {
	if (!token) return NONE;
	if (!kept.has(token)) {
		const saved = storedSelections().find((entry) => entry.token === token);
		if (saved) kept.set(token, { list: saved.list, ids: new Set(saved.ids) });
	}
	const selected = kept.get(token);
	return selected?.list === list ? selected.ids : NONE;
}

function recordSelection(list: string, token: string, ids: ReadonlySet<string>) {
	kept.set(token, { list, ids });
	try {
		const recent = [...storedSelections().filter((entry) => entry.token !== token), { token, list, ids: [...ids] }];
		localStorage.setItem(SELECTION_STORAGE, JSON.stringify(recent.slice(-24)));
	} catch { /* The open tab still keeps its selection if storage is unavailable. */ }
	for (const listener of listeners) listener();
}

/** The address holds one selection token. The matching rows stay on this browser, even across a reload or Undo. */
export function useListSelection(list: string) {
	const { key, pathname, search, state } = useLocation();
	const { conversationId } = useParams();
	const navigate = useNavigate();
	const [pending, setPending] = useState<{ page: string; token: string }>();
	const params = new URLSearchParams(search);
	const token = params.get("sel") ?? (pending?.page === key ? pending.token : null);
	useEffect(() => {
		if (pending && key !== pending.page) setPending(undefined);
	}, [key, pending]);
	const selection = useSyncExternalStore(subscribe, () => selectedByToken(list, token), () => NONE);
	const current = token && selection !== NONE ? token : null;
	const set = (ids: ReadonlySet<string>) => {
		if (current) recordSelection(list, current, ids);
		else if (ids.size) {
			const next = crypto.randomUUID();
			recordSelection(list, next, ids);
			setPending({ page: key, token: next });
			params.set("sel", next);
			navigate({ pathname, search: params.toString() }, {
				replace: Boolean(conversationId), preventScrollReset: true,
				state: conversationId ? { ...state, listEntry: false } : state,
			});
		}
	};
	return [selection, set, (ids: ReadonlySet<string>) => {
		if (current) recordSelection(list, current, ids);
	}] as const;
}

/** The list a row reads in: its conversation's place, or in the Inbox its own kind (our message waits in Sent). */
const folderOf = (hit: Hit) => (hit.email.place && hit.email.place !== "inbox" ? listOfPlace(hit.email.place) : hit.email.folder_id ?? Folders.INBOX);

/**
 * Selection, bulk actions and the keyboard for a list across mailboxes (All Inboxes, search, Later), the
 * same as in one mailbox: tick boxes with shift for a range, j/k to move, Enter to open, e, #, u, s, h and r on the row
 * under the cursor or the open one. Archiving the open conversation opens the next.
 */
export function useCrossList(hits: Hit[], { bulk, open, loadAll, sentIsWaiting = false }: {
	/** The actions the list's bulk bar and keys offer (actionsFor its place); each row still takes only its own. */
	bulk: ReadonlySet<ActionId>;
	/** The list's own sent mail is Waiting on Them, and Done takes it off. */
	sentIsWaiting?: boolean;
	open(hit: Hit): void;
	/** Loads the rows not loaded yet, so selecting all takes every row the count names. */
	loadAll?(): Promise<unknown>;
}) {
	const { pathname, search } = useLocation();
	const navigate = useNavigate();
	const opened = useParams();
	const list = listKey(pathname, search);
	const [selection, setSelection, restoreSelection] = useListSelection(list);
	const [cursor, setCursor] = useState<string | null>(null);
	const anchor = useRef<string | null>(null);
	const [laterFor, setLaterFor] = useState<Hit[] | null>(null);
	const [similar, setSimilar] = useState<Hit | null>(null);
	const run = useRun();
	const requestThreadAction = useUIStore((state) => state.requestThreadAction);
	const keys = hits.map(hitKey);
	const [selecting, setSelecting] = useState(false);
	const selectAll = useRef(false);
	useEffect(() => {
		if (selecting || !selectAll.current) return;
		selectAll.current = false;
		setSelection(new Set(keys));
	});
	const picked = hits.filter((hit) => selection.has(hitKey(hit)));
	const openKey = opened.mailboxId && opened.conversationId ? `${opened.mailboxId}/${opened.conversationId}` : null;

	const check = (hit: Hit, range: boolean) => {
		const key = hitKey(hit);
		const next = new Set(selection);
		if (range && anchor.current && keys.includes(anchor.current)) {
			const [from, to] = [keys.indexOf(anchor.current), keys.indexOf(key)].sort((a, b) => a - b);
			for (const each of keys.slice(from, to + 1)) next.add(each);
		} else if (next.has(key)) next.delete(key);
		else next.add(key);
		anchor.current = key;
		setSelection(next);
	};

	/** Rows leaving the list: the next conversation opens in place of the open one, the way a sweep through mail goes on. */
	const leave = (gone: Set<string>) => {
		if (!openKey || !gone.has(openKey)) return;
		const index = keys.indexOf(openKey);
		const next = hits.slice(index + 1).find((hit) => !gone.has(hitKey(hit))) ?? hits.slice(0, index).reverse().find((hit) => !gone.has(hitKey(hit)));
		if (next) open(next);
		else navigate({ pathname: pathname.split("/").slice(0, 2).join("/"), search }, { replace: true });
	};

	/** What a row can take: the one action set, by where its conversation is. In the Inbox our own message waits on them. */
	const takes = (hit: Hit, action: ActionId) => bulk.has(action) &&
		actionsFor(whereOf(hit.email, sentIsWaiting && hit.email.folder_id === Folders.SENT && (hit.email.place ?? "inbox") === "inbox")).includes(action);

	/** Move rows to a place under one Undo; Undo puts the selection back too. */
	const move = (rows: Hit[], action: "done" | "inbox" | "trash") => {
		const movable = rows.filter((hit) => takes(hit, action));
		if (!movable.length) return;
		const before = selection;
		const gone = new Set(movable.map(hitKey));
		leave(gone);
		const from = folderOf(movable[0]);
		run({
			command: commandOf(action),
			rows: movable.map((hit) => ({ mailboxId: hit.mailboxId, row: hit.email })),
			done: `${ACTIONS[action].done}${movable.length > 1 ? `: ${movable.length} conversations` : ""}`,
			undone: from === Folders.SENT ? "Back in Waiting on Them" : `Moved back to ${getFolderDisplayName(from)}`,
			onRestore: () => restoreSelection(before),
		});
		setSelection(new Set([...selection].filter((key) => !gone.has(key))));
	};

	const markRead = (rows: Hit[], read: boolean) => {
		const marked = rows.filter((hit) => takes(hit, read ? "read" : "unread"));
		if (marked.length) run({ command: commandOf(read ? "read" : "unread"), rows: marked.map((hit) => ({ mailboxId: hit.mailboxId, row: hit.email })) });
	};

	const act = (rows: Hit[], action: ActionId) => {
		if (action === "read" || action === "unread") markRead(rows, action === "read");
		else if (action === "later") {
			const later = rows.filter((hit) => takes(hit, "later"));
			const at = takePickedLater();
			if (!later.length) return;
			if (!at) return setLaterFor(later);
			run({ command: commandOf("later", at), rows: later.map((hit) => ({ mailboxId: hit.mailboxId, row: hit.email })), done: laterDone(at), undone: "Later canceled" });
			// Later takes the conversation off the list the way Done does; sent mail stays in its place.
			const gone = new Set(later.filter((hit) => folderOf(hit) !== Folders.SENT).map(hitKey));
			leave(gone);
			setSelection(new Set([...selection].filter((key) => !gone.has(key))));
		} else move(rows, action);
	};

	const runBulk = (action: ActionId) => act(picked, action);

	// A rule acts in one mailbox: offered when the selection is all from one, matching every sender in it.
	const ruleBox = picked.length && picked.every((hit) => hit.mailboxId === picked[0].mailboxId) ? picked[0].mailboxId : null;
	const makeRule = ruleBox ? () => navigate(`/settings/rules?${new URLSearchParams({
		mailbox: ruleBox,
		from: [...new Set(picked.map((hit) => hit.email.sender.toLowerCase()))].join(","),
	})}`, { state: { ruleSelection: ruleSelection(picked.map((hit) => hit.email)) } }) : undefined;

	const selectSimilar = (hit: Hit, scope: SimilarScope) => {
		const key = similarKey(scope);
		const value = key(hit.email);
		if (value) setSelection(new Set([...selection, ...hits.filter((each) => each.mailboxId === hit.mailboxId && key(each.email) === value).map(hitKey)]));
	};

	const calls = useRef({ act, open, check });
	calls.current = { act, open, check };
	useEffect(() => {
		const onCommand = (event: Event) => {
			const command = (event as CustomEvent<MailCommand>).detail;
			if (command === "close-surface") {
				if (selection.size) setSelection(new Set());
				return;
			}
			if (!hits.length) return;
			const action = actionOfCommand(command);
			// With rows ticked and nothing open, an action takes the ticked rows.
			if (action && picked.length && !openKey) return calls.current.act(picked, action === "read" ? (picked.some((hit) => isUnread(hit.email)) ? "read" : "unread") : action);
			// The focused row is the cursor the person sees; state can trail it by a render when keys come fast.
			const row = document.activeElement?.closest("[data-email-id]");
			const focused = row ? hits.find((hit) => hit.email.id === row.getAttribute("data-email-id")) : undefined;
			const currentKey = (focused && hitKey(focused)) ?? (cursor && keys.includes(cursor) ? cursor : null) ?? openKey;
			const index = currentKey ? keys.indexOf(currentKey) : -1;
			if (command === "next-message" || command === "previous-message") {
				const next = hits[command === "next-message" ? Math.min(index + 1, hits.length - 1) : Math.max(index < 0 ? hits.length - 1 : index - 1, 0)];
				setCursor(hitKey(next));
				if (openKey) calls.current.open(next);
				const element = document.querySelector<HTMLElement>(`[data-email-id="${CSS.escape(next.email.id)}"]`);
				element?.querySelector<HTMLElement>("[data-row-open]")?.focus({ preventScroll: true });
				element?.scrollIntoView({ block: "nearest" });
				return;
			}
			const hit = index >= 0 ? hits[index] : command === "open-message" ? hits[0] : undefined;
			if (!hit) return;
			switch (command) {
				case "open-message":
					calls.current.open(hit);
					return;
				case "reply":
				case "reply-all":
				case "forward":
					// An open conversation answers these itself.
					if (!openKey) {
						calls.current.open(hit);
						requestThreadAction({ emailId: hit.email.id, action: command });
					}
					return;
				default:
					if (!action) return;
					if (action !== "read" && action !== "later" && takes(hit, action)) setCursor(keys[index + 1] ?? keys[index - 1] ?? null);
					calls.current.act([hit], action === "read" ? (isUnread(hit.email) ? "read" : "unread") : action);
			}
		};
		window.addEventListener(MAIL_COMMAND_EVENT, onCommand);
		return () => window.removeEventListener(MAIL_COMMAND_EVENT, onCommand);
	});

	return {
		selection,
		picked,
		cursor,
		check,
		runBulk,
		makeRule,
		selecting,
		toggleAll: () => {
			if (picked.length >= hits.length) return setSelection(new Set());
			setSelection(new Set(keys));
			if (!loadAll) return;
			selectAll.current = true;
			setSelecting(true);
			void loadAll().finally(() => setSelecting(false));
		},
		clear: () => {
			selectAll.current = false;
			setSelection(new Set());
		},
		/** The row's own "Select similar…" entry. */
		similarAction: (hit: Hit): RowAction => ({ key: "similar", label: "Select similar…", icon: <UsersIcon size={16} />, run: () => setSimilar(hit) }),
		dialogs: <>
			{similar && <Suspense><SelectSimilarSheet email={similar.email} onPick={(scope) => selectSimilar(similar, scope)} onClose={() => setSimilar(null)} /></Suspense>}
			{laterFor && <Suspense><LaterDialog rows={laterFor.map((hit) => ({ mailboxId: hit.mailboxId, row: hit.email }))} open onOpenChange={(next) => !next && setLaterFor(null)}
				onDone={() => {
					// Later takes conversations off the list the way Done does; sent mail stays in its place.
					const gone = new Set(laterFor.filter((hit) => folderOf(hit) !== Folders.SENT).map(hitKey));
					leave(gone);
					setSelection(new Set([...selection].filter((key) => !gone.has(key))));
				}} /></Suspense>}
		</>,
	};
}
