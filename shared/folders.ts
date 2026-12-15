// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import type { Place } from "./conversation-state.ts";

/**
 * One name per place: Inbox, Later, Done, Junk and Trash are where a conversation is (its place in conversation_state),
 * and each id is that place's name, its link's segment and, capitalised, its label. A message's own folder_id is its
 * kind only: inbox (received), sent, draft, outbox (on its way out, shown in Sent with its status) or the internal
 * retired copy.
 */
export const Folders = {
	INBOX: "inbox",
	SENT: "sent",
	DRAFT: "draft",
	OUTBOX: "outbox",
	LATER: "later",
	DONE: "done",
	TRASH: "trash",
	JUNK: "junk",
} as const;

/** Persistence-only folders that must never be addressable as mail UI state. */
export const InternalFolders = {
	RETIRED_OUTBOUND: "_cancelled_outbound",
} as const;

export function isInternalFolderId(folderId: string | null | undefined): boolean {
	return folderId === InternalFolders.RETIRED_OUTBOUND;
}

export type FolderId = (typeof Folders)[keyof typeof Folders];

const FOLDER_DISPLAY_NAMES: Record<string, string> = {
	[Folders.INBOX]: "Inbox",
	[Folders.SENT]: "Sent",
	[Folders.DRAFT]: "Drafts",
	[Folders.OUTBOX]: "Sent",
	[Folders.LATER]: "Later",
	[Folders.DONE]: "Done",
	[Folders.TRASH]: "Trash",
	[Folders.JUNK]: "Junk",
};

/** Formatted string for tool parameter descriptions (MCP). */
export const FOLDER_TOOL_DESCRIPTION = "Folder to list: inbox, sent, draft, done, trash, junk";

const PLACES: readonly string[] = [Folders.INBOX, Folders.LATER, Folders.DONE, Folders.JUNK, Folders.TRASH];

/**
 * The ids lists had before they were named for what they are. Anything written with one (a link, a search word, a
 * rule, an import queued before the rename) still means the list it named.
 */
export const RETIRED_FOLDER_IDS: Readonly<Record<string, Place>> = {
	archive: Folders.DONE, snoozed: Folders.LATER, spam: Folders.JUNK, suspicious: Folders.JUNK,
};

/** Today's id for a folder id from any version. */
export const currentFolderId = (folderId: string): string => RETIRED_FOLDER_IDS[folderId.toLowerCase()] ?? folderId;

/** The place a list shows, or null for the lists of mail we wrote (Sent, Drafts, a send on its way). */
export const placeOfList = (folderId: string | null | undefined): Place | null => {
	const id = folderId ? currentFolderId(folderId) : null;
	return id && PLACES.includes(id) ? id as Place : null;
};

/** The list that shows a place: the place's own name. */
export const listOfPlace = (place: Place): FolderId => place;

export function getFolderDisplayName(folderId: string): string {
	return FOLDER_DISPLAY_NAMES[folderId.toLowerCase()] ?? folderId;
}
