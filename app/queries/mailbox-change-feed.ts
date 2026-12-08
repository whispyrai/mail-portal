import type { QueryClient } from "@tanstack/react-query";
import { useUIStore } from "../hooks/useUIStore.ts";
import type { MailboxChange } from "../../shared/mailbox-change-feed.ts";

export interface MailboxChangeFeedStorage {
	getItem(key: string): string | null;
	setItem(key: string, value: string): void;
	removeItem(key: string): void;
}

export function mailboxChangeCursorStorageKey(mailboxId: string): string {
	return `mailbox-change-feed:v1:${encodeURIComponent(mailboxId)}`;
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
