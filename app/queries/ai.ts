import type { OwnerBlank } from "../../shared/owner-blanks.ts";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { ApiError, apiRequest, mailboxPath } from "../../shared/api-request.ts";
import { waitingDraftsQuery } from "./waiting.ts";

/** The AI answers a paused budget or an ungrounded ask as HTTP 200 with its own words for the control it disables. */
export type AiHeld = { state: "budget_paused" | "unsupported"; message: string };
export type DraftHold = AiHeld | { state: "nothing_to_answer"; message: string; canWriteAnyway: boolean };

export type AiDraft = { state: "ready"; body: string; text: string; ownerBlanks: OwnerBlank[]; subject?: string; notes: { label: string; value: string }[] };
type Regeneration = { regeneration?: { id: string; previous?: string } };
export type AiDraftRequest =
	| ({ kind: "reply" | "follow-up"; conversationId: string; messageId?: string; threadMailboxId?: string; automatic?: boolean; writeAnyway?: boolean } & Regeneration)
	| ({ kind: "new"; prompt: string; recipient?: string } & Regeneration)
	| { kind: "refine"; action: AiRefineAction; text: string };
export type AiRefineAction = "shorter" | "warmer" | "more-formal" | "arabic" | "english";

export type BriefLine = { text: string; citations: string[] };
export type BriefContent = { about: BriefLine; owedByUs: BriefLine | null; owedByThem: BriefLine | null; next: BriefLine | null };
export type AiBrief = { state: "ready"; brief: BriefContent } | { state: "not_needed" } | AiHeld;

export type AiTranslation = { state: "ready"; language: string; text: string; truncated: boolean } | AiHeld;


const aiPath = (mailboxId: string) => `${mailboxPath(mailboxId)}/ai`;

export const aiApi = {
	async draft(mailboxId: string, input: AiDraftRequest, signal?: AbortSignal): Promise<AiDraft | DraftHold> {
		const response = await fetch(`${aiPath(mailboxId)}/draft`, {
			method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify(input), signal,
		});
		if (!response.ok) {
			const failure = (await response.json().catch(() => null)) as { error?: string; code?: string } | null;
			throw new ApiError(response.status, failure?.error ?? response.statusText, failure?.code);
		}
		return response.json() as Promise<AiDraft | DraftHold>;
	},
	brief: (mailboxId: string, conversationId: string, signal?: AbortSignal, fresh = false) =>
		apiRequest<AiBrief>(fresh ? "POST" : "GET", `${aiPath(mailboxId)}/conversations/${encodeURIComponent(conversationId)}/brief`, undefined, signal),
	translate: (mailboxId: string, messageId: string, target?: "ar" | "en") =>
		apiRequest<AiTranslation>("POST", `${aiPath(mailboxId)}/messages/${encodeURIComponent(messageId)}/translate`, target ? { target } : {}),
};

export const isAiHeld = (value: { state: string }): value is AiHeld => value.state === "budget_paused" || value.state === "unsupported";

const aiKeys = {
	brief: (mailboxId: string, conversationId: string) => ["ai", mailboxId, "brief", conversationId] as const,
	translation: (mailboxId: string, messageId: string) => ["ai", mailboxId, "translation", messageId] as const,
};

/** The conversation's brief; cached until new mail arrives in it (the caller passes the latest message id). */
export function useConversationBrief(mailboxId: string | undefined, conversationId: string | undefined, latestMessageId: string | undefined) {
	return useQuery({
		queryKey: [...aiKeys.brief(mailboxId ?? "", conversationId ?? ""), latestMessageId ?? ""],
		queryFn: async ({ signal }) => {
			const deadline = AbortSignal.timeout(14_000);
			try {
				return await aiApi.brief(mailboxId!, conversationId!, AbortSignal.any([signal, deadline]));
			} catch (error) {
				if (deadline.aborted && !signal.aborted) return { state: "timed_out" } as const;
				throw error;
			}
		},
		enabled: Boolean(mailboxId && conversationId),
		staleTime: (query) => query.state.data?.state === "timed_out" ? 0 : Number.POSITIVE_INFINITY,
		// New mail in the same conversation keeps the Brief on screen while it is rewritten, so nothing blinks out and back.
		placeholderData: (previous, previousQuery) => previousQuery?.queryKey[3] === conversationId ? previous : undefined,
		retry: false,
	});
}

/** "Not right": the Brief written again from the mail, replacing the one on screen. */
export function useRegenerateBrief(mailboxId: string, conversationId: string, latestMessageId: string) {
	const queryClient = useQueryClient();
	const queryKey = [...aiKeys.brief(mailboxId, conversationId), latestMessageId];
	return useMutation({
		mutationFn: () => aiApi.brief(mailboxId, conversationId, undefined, true),
		onSuccess: async (result) => {
			await queryClient.cancelQueries({ queryKey, exact: true });
			queryClient.setQueryData(queryKey, result);
		},
	});
}

/** A list's conversations waiting on a reply are the ones opened next: their Briefs are written while the list is read, so each opens whole. */
/**
 * The Brief of the first few conversations, asked for once the list has drawn, so each row can read its one line.
 * The server keeps that line too; this fills it in on the visit that first asks.
 */
export function useWarmBriefs(conversations: { mailboxId: string; conversationId: string; latestMessageId: string }[]) {
	const [ready, setReady] = useState(false);
	useEffect(() => {
		const timer = window.setTimeout(() => setReady(true), 1_500);
		return () => window.clearTimeout(timer);
	}, []);
	const first = conversations.slice(0, 6);
	const briefs = useQueries({ queries: first.map(({ mailboxId, conversationId, latestMessageId }) => ({
		queryKey: [...aiKeys.brief(mailboxId, conversationId), latestMessageId],
		queryFn: ({ signal }: { signal: AbortSignal }) => aiApi.brief(mailboxId, conversationId, signal),
		staleTime: Number.POSITIVE_INFINITY,
		enabled: ready,
		retry: false,
	})) });
	return new Map(first.map((entry, index) => {
		const answer = briefs[index]?.data;
		return [entry.conversationId, answer?.state === "ready" ? answer.brief.about.text : undefined];
	}));
}


/** Translation of one message, fetched only once the person asks, then kept. */
export function useTranslation(mailboxId: string | undefined, messageId: string, enabled: boolean, target?: "ar" | "en") {
	return useQuery({
		queryKey: [...aiKeys.translation(mailboxId ?? "", messageId), target ?? ""],
		queryFn: () => aiApi.translate(mailboxId!, messageId, target),
		enabled: Boolean(mailboxId) && enabled,
		staleTime: Number.POSITIVE_INFINITY,
		retry: false,
	});
}

export function useDraftAvailability(mailboxId: string, request: AiDraftRequest | undefined, enabled: boolean) {
	const reply = request?.kind === "reply" ? request : undefined;
	return useQuery({
		queryKey: ["ai", mailboxId, "draft-availability", reply?.threadMailboxId, reply?.conversationId, reply?.messageId],
		queryFn: ({ signal }) => {
			const params = new URLSearchParams();
			if (reply?.threadMailboxId) params.set("threadMailboxId", reply.threadMailboxId);
			if (reply?.messageId) params.set("messageId", reply.messageId);
			return apiRequest<{ availability: "automatic" | "manual" | "hidden" }>("GET",
				`${aiPath(mailboxId)}/conversations/${encodeURIComponent(reply!.conversationId)}/draft-availability?${params}`, undefined, signal);
		},
		enabled: enabled && Boolean(reply),
		staleTime: 30_000,
		retry: false,
	});
}

export function useAiDraft() {
	const cache = useQueryClient();
	return useMutation({
		mutationFn: async ({ mailboxId, request, signal }: { mailboxId: string; request: AiDraftRequest; signal?: AbortSignal }): Promise<AiDraft | DraftHold> => {
			if (request.kind === "follow-up" && !request.regeneration && (request.threadMailboxId ?? mailboxId) === mailboxId) {
				// Every Waiting on them list (a mailbox's, All Inboxes') writes the follow-ups for its first rows ahead; one still being written is waited for.
				const lists = cache.getQueryCache().findAll({ queryKey: ["waiting-drafts"] }).filter((query) => query.state.status === "success" || query.state.fetchStatus === "fetching");
				const drafts = await Promise.all(lists.map((query) => cache.fetchQuery(waitingDraftsQuery(query.queryKey)).catch(() => [])));
				const prepared = drafts.flat().find((draft) => draft.mailboxId === mailboxId && draft.id === request.messageId);
				if (prepared) return { state: "ready", text: prepared.text, body: prepared.body, ownerBlanks: prepared.ownerBlanks, notes: [] };
			}
			const deadline = AbortSignal.timeout(30_000);
			try {
				return await aiApi.draft(mailboxId, request, signal ? AbortSignal.any([signal, deadline]) : deadline);
			} catch (error) {
				if (deadline.aborted && !signal?.aborted) return { state: "unsupported", message: "Couldn’t write this one. Try again." };
				throw error;
			}
		},
	});
}
