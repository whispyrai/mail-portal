import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router";
import { useUIStore } from "../hooks/useUIStore.ts";
import {
	decodeMailboxChangeCursor,
	type MailboxChange,
	type MailboxChangePage,
} from "../../shared/mailbox-change-feed.ts";
import api from "../services/api.ts";
import { useMailFeed } from "./mail-feed.ts";
import {
	clearSemanticSearchSession,
	clearSemanticSearchSessionForMailbox,
	clearSemanticSearchSessionForMailboxChanges,
} from "../lib/semantic-search-session.ts";

export interface MailboxChangeFeedStorage {
	getItem(key: string): string | null;
	setItem(key: string, value: string): void;
	removeItem(key: string): void;
}

type MailboxChangeFeedRequest = (
	mailboxId: string,
	cursor: string | null,
	options?: { signal?: AbortSignal },
) => Promise<MailboxChangePage>;

export function mailboxChangeCursorStorageKey(mailboxId: string): string {
	return `mailbox-change-feed:v1:${encodeURIComponent(mailboxId)}`;
}

function readCursor(storage: MailboxChangeFeedStorage, mailboxId: string): string | null {
	const key = mailboxChangeCursorStorageKey(mailboxId);
	try {
		const raw = storage.getItem(key);
		if (raw === null) return null;
		const parsed: unknown = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
		const record = parsed as Record<string, unknown>;
		if (
			Object.keys(record).join(",") !== "version,cursor" ||
			record.version !== 1 ||
			typeof record.cursor !== "string"
		) throw new Error();
		decodeMailboxChangeCursor(record.cursor);
		return record.cursor;
	} catch {
		try {
			storage.removeItem(key);
		} catch {
			// Storage can be unavailable in private or hardened browser contexts.
		}
		return null;
	}
}

function writeCursor(
	storage: MailboxChangeFeedStorage,
	mailboxId: string,
	cursor: string,
): void {
	try {
		storage.setItem(
			mailboxChangeCursorStorageKey(mailboxId),
			JSON.stringify({ version: 1, cursor }),
		);
	} catch {
		// The in-memory cursor remains authoritative for this mounted route.
	}
}

type InvalidatedQueryRoot =
	| "attachments"
	| "automations"
	| "conversation-activity"
	| "emails"
	| "folders"
	| "labels"
	| "outbound"
	| "people"
	| "recipient-suggestions"
	| "saved-view-results"
	| "search";

const INVALIDATED_ROOTS_BY_RESOURCE: Record<MailboxChange["resource"], readonly InvalidatedQueryRoot[]> = {
	message: [
		"attachments",
		"conversation-activity",
		"emails",
		"folders",
		"people",
		"recipient-suggestions",
		"saved-view-results",
		"search",
	],
	attachment: [
		"attachments",
		"conversation-activity",
		"emails",
		"people",
		"saved-view-results",
		"search",
	],
	folder: ["attachments", "emails", "folders", "saved-view-results", "search"],
	label: ["emails", "labels", "saved-view-results", "search"],
	message_label: ["conversation-activity", "emails", "saved-view-results", "search"],
	delivery: ["conversation-activity", "emails", "outbound"],
	delivery_attempt: ["conversation-activity", "emails", "outbound"],
	automation_rule: ["automations"],
	automation_run: ["automations"],
};

export function invalidateMailboxChangeQueries(
	queryClient: QueryClient,
	mailboxId: string,
	changes: readonly MailboxChange[],
): Promise<void> {
	clearSemanticSearchSessionForMailboxChanges(mailboxId, changes);
	const roots = new Set<InvalidatedQueryRoot>();
	let messagePeopleChanged = false;
	let attachmentPeopleChanged = false;
	for (const change of changes) {
		if (change.resource === "message") messagePeopleChanged = true;
		if (change.resource === "attachment") attachmentPeopleChanged = true;
		for (const root of INVALIDATED_ROOTS_BY_RESOURCE[change.resource]) roots.add(root);
	}
	if (roots.size === 0) return Promise.resolve();
	return queryClient.invalidateQueries({
		predicate: (query) => {
			const [root, scopedMailboxId, projection] = query.queryKey;
			if (root === "people" && scopedMailboxId === mailboxId) {
				return messagePeopleChanged ||
					(attachmentPeopleChanged && (projection === "detail" || projection === "timeline"));
			}
			return (
				typeof root === "string" &&
				roots.has(root as InvalidatedQueryRoot) &&
				scopedMailboxId === mailboxId &&
				!(root === "attachments" && projection === "bytes")
			);
		},
	});
}

const volatileCursorValues = new Map<string, string>();
const volatileCursorStorage: MailboxChangeFeedStorage = {
	getItem: (key) => volatileCursorValues.get(key) ?? null,
	setItem: (key, value) => {
		volatileCursorValues.set(key, value);
	},
	removeItem: (key) => {
		volatileCursorValues.delete(key);
	},
};

export function resolveMailboxChangeFeedStorage(
	readStorage: () => MailboxChangeFeedStorage,
): MailboxChangeFeedStorage {
	try {
		return readStorage();
	} catch {
		return volatileCursorStorage;
	}
}

function removeCursor(storage: MailboxChangeFeedStorage, mailboxId: string): void {
	try {
		storage.removeItem(mailboxChangeCursorStorageKey(mailboxId));
	} catch {
		// Access revocation still purges memory/query state if storage is unavailable.
	}
}

export function evictRevokedMailbox(
	queryClient: QueryClient,
	mailboxId: string,
	options: { preserveGlobalToday?: boolean } = {},
): void {
	clearSemanticSearchSessionForMailbox(mailboxId);
	queryClient.removeQueries({
		predicate: (query) => query.queryKey[1] === mailboxId,
	});
	void queryClient.invalidateQueries({
		queryKey: ["mailboxes"],
		exact: true,
	});
	if (!options.preserveGlobalToday) {
		queryClient.removeQueries({ queryKey: ["global-today"] });
	}
	queryClient.removeQueries({ queryKey: ["global-today-brief"] });
	const ui = useUIStore.getState();
	ui.closeCompose(false);
	ui.closePanel();
}

export function exitRevokedMailbox(input: {
	queryClient: QueryClient;
	mailboxId: string;
	storage: MailboxChangeFeedStorage;
	onExit?: (mailboxId: string) => void;
}): void {
	removeCursor(input.storage, input.mailboxId);
	evictRevokedMailbox(input.queryClient, input.mailboxId);
	input.onExit?.(input.mailboxId);
}

export async function reconcileMailboxChangeFeedOnce(input: {
	mailboxId: string;
	queryClient: QueryClient;
	storage: MailboxChangeFeedStorage;
	request?: MailboxChangeFeedRequest;
	cursor?: string;
	signal?: AbortSignal;
	isCurrent?: () => boolean;
}): Promise<readonly MailboxChange[]> {
	const cursor = input.cursor ?? readCursor(input.storage, input.mailboxId);
	const page = await (input.request ?? api.listMailboxChanges)(
		input.mailboxId,
		cursor,
		{ signal: input.signal },
	);
	if (input.signal?.aborted || input.isCurrent?.() === false) return [];
	await invalidateMailboxChangeQueries(input.queryClient, input.mailboxId, page.changes);
	if (input.signal?.aborted || input.isCurrent?.() === false) return page.changes;
	writeCursor(input.storage, input.mailboxId, page.nextCursor);
	return page.changes;
}

export async function resetMailboxChangeFeedBaseline(input: {
	mailboxId: string;
	storage: MailboxChangeFeedStorage;
	request?: MailboxChangeFeedRequest;
	signal?: AbortSignal;
	isCurrent?: () => boolean;
}): Promise<string> {
	const page = await (input.request ?? api.listMailboxChanges)(
		input.mailboxId,
		null,
		{ signal: input.signal },
	);
	if (input.signal?.aborted || input.isCurrent?.() === false)
		return page.nextCursor;
	writeCursor(input.storage, input.mailboxId, page.nextCursor);
	return page.nextCursor;
}

function sessionLost(queryClient: QueryClient) {
	clearSemanticSearchSession();
	queryClient.clear();
	const ui = useUIStore.getState();
	ui.closeCompose(false);
	ui.closePanel();
	window.location.replace("/login");
}

/** The open mailbox's share of the one tab feed: leave it when access is taken away. */
export function useMailboxChangeFeed(mailboxId: string | undefined): void {
	const queryClient = useQueryClient();
	const navigate = useNavigate();
	useMailFeed({
		onMailboxGone: (goneId) => {
			if (goneId !== mailboxId) return;
			exitRevokedMailbox({
				queryClient,
				mailboxId: goneId,
				storage: resolveMailboxChangeFeedStorage(() => window.localStorage),
				onExit: () => navigate("/", { replace: true }),
			});
		},
		onSessionLost: () => sessionLost(queryClient),
	});
}

/** Pages that read several mailboxes share the same one feed. */
export function useMailboxChangeFeeds(_mailboxIds: readonly string[], onSessionLost: () => void): void {
	useMailFeed({ onSessionLost });
}
