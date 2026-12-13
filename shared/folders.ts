// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import type { Place } from "./conversation-state.ts";

/**
 * The lists a person opens, by the ids their links use. Inbox, Later, Done, Junk and Trash are where a conversation is
 * (its place in conversation_state); Sent, Drafts and Outbox are kinds of message we wrote. A message's own folder_id is
 * its kind only: inbox (received), sent, draft, outbox (on its way) or the internal retired copy.
 *
 * Junk is one list for spam and impersonation alike (each row says which); its link keeps the id "spam".
 */
export const Folders = {
	INBOX: "inbox",
	SENT: "sent",
	DRAFT: "draft",
	OUTBOX: "outbox",
	SNOOZED: "snoozed",
	ARCHIVE: "archive",
	TRASH: "trash",
	JUNK: "spam",
} as const;

/** Persistence-only folders that must never be addressable as mail UI state. */
export const InternalFolders = {
	RETIRED_OUTBOUND: "_cancelled_outbound",
} as const;

export function isInternalFolderId(folderId: string | null | undefined): boolean {
	return folderId === InternalFolders.RETIRED_OUTBOUND;
}

export type FolderId = (typeof Folders)[keyof typeof Folders];

/** The folders a person can open as a list besides the Inbox: Sent, Drafts, Done, Trash and Junk. */
export const LIST_FOLDER_IDS: readonly FolderId[] = [Folders.SENT, Folders.DRAFT, Folders.ARCHIVE, Folders.TRASH, Folders.JUNK];

const FOLDER_DISPLAY_NAMES: Record<string, string> = {
	[Folders.INBOX]: "Inbox",
	[Folders.SENT]: "Sent",
	[Folders.DRAFT]: "Drafts",
	[Folders.OUTBOX]: "Sending",
	[Folders.SNOOZED]: "Later",
	[Folders.ARCHIVE]: "Done",
	[Folders.TRASH]: "Trash",
	[Folders.JUNK]: "Junk",
};

/** Formatted string for tool parameter descriptions (MCP). */
export const FOLDER_TOOL_DESCRIPTION = "Folder to list: inbox, sent, draft, archive, trash, spam (Junk)";

const PLACE_OF_LIST: Partial<Record<string, Place>> = {
	[Folders.INBOX]: "inbox",
	[Folders.SNOOZED]: "later",
	[Folders.ARCHIVE]: "done",
	[Folders.JUNK]: "junk",
	[Folders.TRASH]: "trash",
};

/** The place a list shows, or null for the lists of mail we wrote (Sent, Drafts, Outbox). */
export const placeOfList = (folderId: string | null | undefined): Place | null => (folderId && PLACE_OF_LIST[folderId]) || null;

/** The list that shows a place, by its link id. */
export const listOfPlace = (place: Place): FolderId =>
	(Object.entries(PLACE_OF_LIST).find(([, each]) => each === place)?.[0] ?? Folders.INBOX) as FolderId;

export function getFolderDisplayName(folderId: string): string {
	return FOLDER_DISPLAY_NAMES[folderId.toLowerCase()] ?? folderId;
}

export const isListFolder = (value: string | undefined): value is FolderId => LIST_FOLDER_IDS.includes(value as FolderId);
