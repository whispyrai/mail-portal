import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import api from "../services/api.ts";
import { ApiError } from "../../shared/api-request.ts";
import { mailApi } from "../../shared/mail-api.ts";
import type { MailboxFeed, PresenceHeartbeat } from "../../shared/mailbox-change-feed.ts";
import { currentHeartbeat, publishPresence, REPLY_PRESENCE_CHANGE } from "./presence.ts";
import { invalidateMailboxChangeQueries } from "./mailbox-change-feed.ts";
import { queryKeys } from "./keys.ts";

/** How often the one feed asks while someone is looking, and while every tab is hidden. */
export const FEED_VISIBLE_MS = 5_000;
export const FEED_HIDDEN_MS = 60_000;
const FOLLOWER_VISIBLE_PING_MS = 20_000;

type FeedResult = { mailboxes: Record<string, MailboxFeed>; cursors: Record<string, string> };
type Message =
	| { type: "result"; result: FeedResult }
	| { type: "visible"; heartbeat: PresenceHeartbeat | null; replyChanged?: boolean }
	| { type: "lost-session" };

export type FeedEvents = {
	/** The open mailbox is no longer in the feed: access was taken away. */
	onMailboxGone?: (mailboxId: string) => void;
	onSessionLost: () => void;
};

/**
 * Apply one feed answer to this tab: refresh what changed, keep presence and Outbox current.
 * Every tab applies the leader's answers, so a follower makes requests only for lists that really changed.
 */
export function applyFeedResult(queryClient: QueryClient, result: FeedResult, previous: FeedResult | null, selfEmail: string | null) {
	for (const [mailboxId, feed] of Object.entries(result.mailboxes)) {
		if (feed.changes.length > 0) {
			void invalidateMailboxChangeQueries(queryClient, mailboxId, feed.changes);
			if (feed.changes.some((change) => change.resource === "message")) {
				void queryClient.invalidateQueries({ queryKey: ["all-inboxes"] });
				void queryClient.invalidateQueries({ queryKey: ["follow-up"] });
				void queryClient.invalidateQueries({ queryKey: ["later"] });
				void queryClient.invalidateQueries({ queryKey: ["unified-search"] });
			}
			if (feed.changes.some((change) => change.resource === "attachment" || change.resource === "message")) {
				void queryClient.invalidateQueries({ queryKey: ["search-files"] });
			}
		}
		if (feed.counts) {
			queryClient.setQueryData(queryKeys.folders.list(mailboxId), feed.counts.folders);
			queryClient.setQueryData(["sidebar-outbox", mailboxId], feed.counts.outbox);
		}
		const before = previous?.mailboxes[mailboxId]?.counts;
		if (feed.counts && before && JSON.stringify(feed.counts.outbox) !== JSON.stringify(before.outbox)) {
			void queryClient.invalidateQueries({ queryKey: ["outbound", mailboxId] });
		}
		publishPresence(mailboxId, feed.presence, selfEmail);
	}
}

/**
 * One feed per browser, not per tab: tabs elect a leader through a Web Lock; only the leader calls
 * POST /api/v1/changes and it shares each answer with the other tabs over a BroadcastChannel.
 */
function startFeed(queryClient: QueryClient, events: FeedEvents) {
	let me: string | null = null;
	void queryClient.ensureQueryData({ queryKey: queryKeys.currentActor, queryFn: () => api.getCurrentActor() }).then((actor) => {
		me = actor.email;
	}, () => {});
	const selfEmail = () => me;
	const channel = new BroadcastChannel("mail-feed:v1");
	let stopped = false;
	let last: FeedResult | null = null;
	let cursors: Record<string, string> = {};
	let followerVisibleUntil = 0;
	let followerHeartbeat: PresenceHeartbeat | null = null;
	let wake: (() => void) | null = null;
	let refreshRequested = false;
	const refresh = () => {
		if (wake) wake();
		else refreshRequested = true;
	};
	const releaseLock = new AbortController();

	const accept = (result: FeedResult) => {
		applyFeedResult(queryClient, result, last, selfEmail());
		for (const mailboxId of Object.keys(last?.mailboxes ?? {})) if (!(mailboxId in result.mailboxes)) events.onMailboxGone?.(mailboxId);
		last = result;
		cursors = result.cursors;
	};

	channel.onmessage = (event: MessageEvent<Message>) => {
		const message = event.data;
		if (message.type === "result") accept(message.result);
		else if (message.type === "lost-session") events.onSessionLost();
		else {
			// Only a tab coming into view speeds the leader up; a ping from a tab already looking changes nothing.
			const wasLooking = anyoneLooking();
			followerVisibleUntil = Date.now() + FOLLOWER_VISIBLE_PING_MS * 2;
			followerHeartbeat = message.heartbeat;
			if (!wasLooking || message.replyChanged) refresh();
		}
	};

	const anyoneLooking = () => document.visibilityState === "visible" || Date.now() < followerVisibleUntil;
	const heartbeat = () => {
		const here = currentHeartbeat();
		const elsewhere = Date.now() < followerVisibleUntil ? followerHeartbeat : null;
		if (here?.state === "replying") return here;
		if (elsewhere?.state === "replying") return elsewhere;
		return document.visibilityState === "visible" ? here : elsewhere ?? here;
	};

	async function lead() {
		let failures = 0;
		const onVisible = () => {
			if (document.visibilityState === "visible" && Date.now() >= followerVisibleUntil) refresh();
		};
		document.addEventListener("visibilitychange", onVisible);
		window.addEventListener("online", onVisible);
		try {
			while (!stopped) {
				refreshRequested = false;
				try {
					const answer = await mailApi.changes({ cursors, presence: heartbeat() });
					const result: FeedResult = {
						mailboxes: answer.mailboxes,
						cursors: Object.fromEntries(Object.entries(answer.mailboxes).map(([id, feed]) => [id, feed.nextCursor])),
					};
					if (stopped) return;
					accept(result);
					channel.postMessage({ type: "result", result } satisfies Message);
					failures = 0;
				} catch (error) {
					if (error instanceof ApiError && error.status === 401) {
						channel.postMessage({ type: "lost-session" } satisfies Message);
						events.onSessionLost();
						return;
					}
					failures++;
				}
				if (stopped || (refreshRequested && !failures)) continue;
				const base = anyoneLooking() ? FEED_VISIBLE_MS : FEED_HIDDEN_MS;
				await new Promise<void>((done) => {
					const timer = window.setTimeout(done, Math.min(base * 2 ** failures, 5 * 60_000));
					wake = () => {
						window.clearTimeout(timer);
						done();
					};
				});
				wake = null;
			}
		} finally {
			document.removeEventListener("visibilitychange", onVisible);
			window.removeEventListener("online", onVisible);
		}
	}

	// Followers say when they are looking, so a hidden leader keeps the quick pace and carries their presence.
	const ping = () => {
		if (document.visibilityState === "visible") channel.postMessage({ type: "visible", heartbeat: currentHeartbeat() } satisfies Message);
	};
	let pulse: number | undefined;
	const onReply = () => {
		window.clearTimeout(pulse);
		pulse = window.setTimeout(() => {
			if (document.visibilityState !== "visible") return;
			channel.postMessage({ type: "visible", heartbeat: currentHeartbeat(), replyChanged: true } satisfies Message);
			refresh();
		}, 150);
	};
	window.addEventListener(REPLY_PRESENCE_CHANGE, onReply);
	const pinger = window.setInterval(ping, FOLLOWER_VISIBLE_PING_MS);
	document.addEventListener("visibilitychange", ping);
	ping();

	if (navigator.locks) {
		void navigator.locks.request("mail-feed:leader", { signal: releaseLock.signal }, () => (stopped ? undefined : lead())).catch(() => {});
	} else {
		void lead();
	}

	return () => {
		stopped = true;
		wake?.();
		releaseLock.abort();
		window.clearInterval(pinger);
		window.clearTimeout(pulse);
		window.removeEventListener(REPLY_PRESENCE_CHANGE, onReply);
		document.removeEventListener("visibilitychange", ping);
		channel.close();
	};
}

let running: { stop: () => void; listeners: Set<{ current: FeedEvents }> } | null = null;

/** Mount anywhere the mail is on screen; every mount in a tab shares the one feed. It starts once `enabled`. */
export function useMailFeed(events: FeedEvents, enabled = true) {
	const queryClient = useQueryClient();
	const latest = useRef(events);
	latest.current = events;
	useEffect(() => {
		if (!enabled) return;
		if (!running) {
			const listeners = new Set<{ current: FeedEvents }>();
			running = {
				listeners,
				stop: startFeed(queryClient, {
					onMailboxGone: (mailboxId) => listeners.forEach((handler) => handler.current.onMailboxGone?.(mailboxId)),
					onSessionLost: () => [...listeners][0]?.current.onSessionLost(),
				}),
			};
		}
		const feed = running;
		feed.listeners.add(latest);
		return () => {
			feed.listeners.delete(latest);
			if (feed.listeners.size === 0) {
				feed.stop();
				running = null;
			}
		};
	}, [enabled, queryClient]);
}
