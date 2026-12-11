// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import { create } from "zustand";
import type { Email } from "~/types";
import {
	clearComposeRecovery,
	hasComposeRecovery,
} from "../lib/compose-recovery.ts";
export type ComposeMode = "new" | "reply" | "reply-all" | "forward";

/** One accepted send being watched through to a truthful outcome. */
export type PendingSend = {
	deliveryId: string;
	/** The message the delivery places in Sent; scopes the outcome poll. */
	emailId: string;
	mailboxId: string;
	/** Where the answered conversation lives, when it was sent from another mailbox. */
	threadMailboxId?: string;
	/** When the message leaves: Undo holds until then. */
	undoUntil?: string;
	scheduledFor?: string;
	/** Replay copy from the enqueue policy, when it supersedes "Sending…". */
	title?: string;
	canUndo: boolean;
	/** How it was written, so Undo brings it back the same way. */
	mode?: ComposeMode;
	/** The conversation a reply answers: its sending line shows there, at the end of that conversation. */
	conversationId?: string;
	/** The message a reply answers, so Undo reopens it answering the same one. */
	originalEmailId?: string;
	/** Keep the correction linked if the sender undoes and tries again. */
	correctsEmailId?: string;
	/** Who it goes to, named while it can still be undone. */
	to?: string;
};

/** A bulk message on its way out, watched to the end from anywhere in the app and across reloads. */
export type Campaign = { mailboxId: string; jobId: string; total: number; subject: string };

const CAMPAIGNS_KEY = "mail:bulk-campaigns";
function storedCampaigns(): Campaign[] {
	try {
		return typeof localStorage === "undefined" ? [] : JSON.parse(localStorage.getItem(CAMPAIGNS_KEY) ?? "[]");
	} catch {
		return [];
	}
}
function storeCampaigns(campaigns: Campaign[]) {
	try {
		localStorage.setItem(CAMPAIGNS_KEY, JSON.stringify(campaigns));
	} catch { /* The watcher still holds them for this tab. */ }
	return { campaigns };
}

/** A reply or forward asked for from the list, answered once its thread loads. */
export type ThreadAction = {
	emailId: string;
	action: "reply" | "reply-all" | "forward";
	/** The reply starts with an AI draft of this kind. */
	aiDraft?: ComposeOptions["aiDraft"];
};

export interface ComposeOptions {
	mode: ComposeMode;
	/** Optional truthful recipient seed for a new message. */
	initialTo?: string;
	originalEmail?: Email | null;
	/** When editing a draft, this holds the draft email to pre-fill the composer */
	draftEmail?: Email | null;
	/** The mailbox that draft lives in and sends from, when it is not the conversation's (Undo of a reply sent as yourself). */
	draftMailboxId?: string;
	/** Start the composer with Draft with AI already running (the brief's next step, Draft follow-up). */
	aiDraft?: "reply" | "follow-up";
	/** Open on "To many people": one message, each person gets their own copy. */
	bulk?: boolean;
	/** Fix and resend: the address that bounced, selected in the recipients so it can be corrected. */
	highlightRecipient?: string;
	/** Existing failed message this send replaces once accepted. */
	correctsEmailId?: string;
}

/** Two compose requests aim at the same thing when mode and both anchors match. */
function isSameComposeTarget(a: ComposeOptions, b: ComposeOptions): boolean {
	// A draft with no id is a freshly seeded body (an AI reply, an agent draft).
	// Each one is new content, so it is never the request already open.
	if (b.draftEmail && !b.draftEmail.id) return false;
	return (
		a.mode === b.mode &&
		(a.originalEmail?.id ?? null) === (b.originalEmail?.id ?? null) &&
		(a.draftEmail?.id ?? null) === (b.draftEmail?.id ?? null) &&
		(a.initialTo ?? "") === (b.initialTo ?? "") &&
		Boolean(a.bulk) === Boolean(b.bulk)
	);
}

/** The unconditional "open the composer on this target" transition. */
function openComposeState(
	selectedEmailId: string | null,
	next: ComposeOptions,
): Partial<UIState> {
	clearComposeRecovery();
	const isReplyOrForward = next.mode === "reply" ||
		next.mode === "reply-all" ||
		next.mode === "forward";
	return {
		isComposing: true,
		queuedCompose: null,
		// Any composer that opens supersedes a keyboard reply still waiting on
		// its thread, which must not fire later when this composer closes.
		pendingThreadAction: null,
		_previousEmailId: selectedEmailId,
		// Keep selectedEmailId when replying/forwarding so the thread stays visible
		selectedEmailId: isReplyOrForward ? selectedEmailId : null,
		composeOptions: next,
		isSidebarOpen: false,
	};
}

interface UIState {
	// Side panel state
	selectedEmailId: string | null;
	isComposing: boolean;
	_previousEmailId: string | null;
	selectEmail: (id: string | null) => void;
	startCompose: (options?: ComposeOptions) => void;
	closePanel: () => void;
	/** Counts every request to close the open conversation, so the route closes it whatever the selection says. */
	panelCloses: number;
	closeCompose: (restorePreviousSelection?: boolean) => void;

	// Compose options
	composeOptions: ComposeOptions;

	// A compose request parked behind the open composer's discard confirmation.
	queuedCompose: ComposeOptions | null;
	applyQueuedCompose: () => void;
	cancelQueuedCompose: () => void;

	// Keyboard replies resolve their target in the open conversation, exactly as
	// its buttons do, because a list row lacks the Cc and Reply-To they need.
	pendingThreadAction: ThreadAction | null;
	requestThreadAction: (action: ThreadAction) => void;
	clearThreadAction: () => void;

	// Accepted sends still waiting on a provider outcome. Held here, outside the
	// composer, because the composer unmounts the moment a send is accepted.
	pendingSends: PendingSend[];
	trackSend: (send: PendingSend) => void;
	resolveSend: (deliveryId: string) => void;

	campaigns: Campaign[];
	trackCampaign: (campaign: Campaign) => void;
	finishCampaign: (jobId: string) => void;

	// Mobile sidebar
	isSidebarOpen: boolean;
	openSidebar: () => void;
	closeSidebar: () => void;
	toggleSidebar: () => void;

}

export const useUIStore = create<UIState>((set, get) => ({
	selectedEmailId: null,
	isComposing: false,
	_previousEmailId: null,
	panelCloses: 0,
	composeOptions: { mode: "new", originalEmail: null },
	queuedCompose: null,
	pendingThreadAction: null,
	pendingSends: [],
	campaigns: storedCampaigns(),
	isSidebarOpen: false,

	selectEmail: (id) =>
		set((state) => ({
			selectedEmailId: id,
			pendingThreadAction:
				state.pendingThreadAction?.emailId === id
					? state.pendingThreadAction
					: null,
		})),

	startCompose: (options) =>
		set((state) => {
			const next: ComposeOptions = options ?? { mode: "new", originalEmail: null };
			if (state.isComposing) {
				// Re-asking for the composer that is already open changes nothing.
				if (isSameComposeTarget(state.composeOptions, next)) return {};
				// Unsaved work is never discarded silently: park the request and let
				// the open composer resolve it through its own discard confirmation.
				if (hasComposeRecovery()) return { queuedCompose: next };
			}
			return openComposeState(state.selectedEmailId, next);
		}),

	applyQueuedCompose: () =>
		set((state) =>
			state.queuedCompose
				? openComposeState(state.selectedEmailId, state.queuedCompose)
				: {},
		),

	cancelQueuedCompose: () => set({ queuedCompose: null }),

	requestThreadAction: (action) =>
		set({ selectedEmailId: action.emailId, pendingThreadAction: action }),

	clearThreadAction: () => set({ pendingThreadAction: null }),

	trackSend: (send) =>
		set((state) =>
			state.pendingSends.some((held) => held.deliveryId === send.deliveryId)
				? {}
				: { pendingSends: [...state.pendingSends, send] },
		),

	resolveSend: (deliveryId) =>
		set((state) => ({
			pendingSends: state.pendingSends.filter(
				(send) => send.deliveryId !== deliveryId,
			),
		})),

	trackCampaign: (campaign) =>
		set((state) => storeCampaigns([...state.campaigns.filter((held) => held.jobId !== campaign.jobId), campaign])),

	finishCampaign: (jobId) =>
		set((state) => storeCampaigns(state.campaigns.filter((campaign) => campaign.jobId !== jobId))),

	closePanel: () => set((state) => ({ selectedEmailId: null, pendingThreadAction: null, panelCloses: state.panelCloses + 1 })),

	closeCompose: (restorePreviousSelection = true) =>
		set((state) => {
			clearComposeRecovery();
			return {
			isComposing: false,
			selectedEmailId: restorePreviousSelection
				? state._previousEmailId
				: null,
			_previousEmailId: null,
			composeOptions: { mode: "new" as const, originalEmail: null },
			};
		}),

	openSidebar: () => set({ isSidebarOpen: true }),
	closeSidebar: () => set({ isSidebarOpen: false }),
	toggleSidebar: () => set({ isSidebarOpen: !get().isSidebarOpen }),

}));
