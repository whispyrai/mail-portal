// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

/**
 * Canonical folder IDs. Every part of the stack (API routes, Durable Object, MCP, lists) references them; this module is
 * the single source of truth. The set is fixed: there are no custom folders.
 *
 * Junk is one folder for spam and impersonation alike (each row says which); it keeps the storage id "spam".
 * Outbox holds a message only while it is on its way out: its state shows on the message, never as a list to open.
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

/** The folders a person can open as a list besides the Inbox: Sent, Drafts, Archive, Trash and Junk. */
export const LIST_FOLDER_IDS: readonly FolderId[] = [Folders.SENT, Folders.DRAFT, Folders.ARCHIVE, Folders.TRASH, Folders.JUNK];

const FOLDER_DISPLAY_NAMES: Record<string, string> = {
	[Folders.INBOX]: "Inbox",
	[Folders.SENT]: "Sent",
	[Folders.DRAFT]: "Drafts",
	[Folders.OUTBOX]: "Sending",
	[Folders.SNOOZED]: "Later",
	[Folders.ARCHIVE]: "Archive",
	[Folders.TRASH]: "Trash",
	[Folders.JUNK]: "Junk",
};

/** Formatted string for tool parameter descriptions (MCP). */
export const FOLDER_TOOL_DESCRIPTION = "Folder to list: inbox, sent, draft, archive, trash, spam (Junk)";

export function getFolderDisplayName(folderId: string): string {
	return FOLDER_DISPLAY_NAMES[folderId.toLowerCase()] ?? folderId;
}

export const isListFolder = (value: string | undefined): value is FolderId => LIST_FOLDER_IDS.includes(value as FolderId);
