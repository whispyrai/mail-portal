import { useEffect, useSyncExternalStore } from "react";
import type { MailboxFeed, PresenceEntry, PresenceHeartbeat, TeammateActivity } from "../../shared/mailbox-change-feed.ts";

/**
 * Who else has a conversation open, as the one change feed last heard it, what teammates did in conversations before
 * (opened one, have a draft in one), and what this tab says about itself.
 */
let byMailbox: Record<string, PresenceEntry[]> = {};
let activityByMailbox: Record<string, NonNullable<MailboxFeed["activity"]>> = {};
let self: string | null = null;
/** Every mounted report; the open reply outranks the pane that shows the same conversation. */
const reports = new Set<PresenceHeartbeat>();
const listeners = new Set<() => void>();
const NONE: PresenceEntry[] = [];
const NO_ACTIVITY: TeammateActivity[] = [];
export const PRESENCE_CHANGE = "mail:presence-change";

export function publishPresence(mailboxId: string, entries: PresenceEntry[], selfEmail: string | null, activity?: MailboxFeed["activity"]) {
	self = selfEmail;
	byMailbox = { ...byMailbox, [mailboxId]: entries };
	if (activity) activityByMailbox = { ...activityByMailbox, [mailboxId]: activity };
	for (const listener of listeners) listener();
}

/** The activity version this browser holds per shared mailbox, so the feed sends activity only when it changed. */
export const activityVersions = () => Object.fromEntries(Object.entries(activityByMailbox).map(([mailboxId, activity]) => [mailboxId, activity.version]));

export function currentHeartbeat(): PresenceHeartbeat | null {
	const all = [...reports].reverse();
	return all.find((report) => report.state === "replying") ?? all[0] ?? null;
}

const subscribe = (listener: () => void) => {
	listeners.add(listener);
	return () => listeners.delete(listener);
};

/** Teammates in this conversation right now, never the viewer. */
export function useConversationPresence(mailboxId: string | undefined, conversationId: string | null | undefined): PresenceEntry[] {
	const entries = useSyncExternalStore(subscribe, () => (mailboxId ? byMailbox[mailboxId] ?? NONE : NONE), () => NONE);
	if (!conversationId) return NONE;
	return entries.filter((entry) => entry.conversationId === conversationId && entry.email.toLowerCase() !== self?.toLowerCase());
}

/** What teammates did in this conversation before now, newest first, never the viewer. */
export function useConversationActivity(mailboxId: string | undefined, conversationId: string | null | undefined): TeammateActivity[] {
	const entries = useSyncExternalStore(subscribe, () => (mailboxId ? activityByMailbox[mailboxId]?.entries ?? NO_ACTIVITY : NO_ACTIVITY), () => NO_ACTIVITY);
	if (!conversationId) return NO_ACTIVITY;
	return entries.filter((entry) => entry.conversationId === conversationId && entry.email.toLowerCase() !== self?.toLowerCase());
}

/** Say "I am viewing / replying to this conversation" on the next feed calls, for as long as the caller is mounted. */
export function useReportPresence(mailboxId: string | undefined, conversationId: string | null | undefined, state: PresenceHeartbeat["state"]) {
	useEffect(() => {
		if (!mailboxId || !conversationId) return;
		const mine = { mailboxId, conversationId, state };
		reports.add(mine);
		// The feed hears at once, so an open is kept for teammates even when it lasts a moment.
		const changed = () => window.dispatchEvent(new Event(PRESENCE_CHANGE));
		changed();
		return () => {
			reports.delete(mine);
			changed();
		};
	}, [mailboxId, conversationId, state]);
}
