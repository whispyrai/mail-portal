import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { ApiError, apiRequest, mailboxPath } from "../../shared/api-request.ts";
import { waitingDraftsQuery } from "./waiting.ts";

/** The AI answers a paused budget or an ungrounded ask as HTTP 200 with its own words for the control it disables. */
export type AiHeld = { state: "budget_paused" | "unsupported"; message: string };

export type AiDraft = { state: "ready"; body: string; text: string; subject?: string; notes: { label: string; value: string }[] };
type Regeneration = { regeneration?: { id: string; previous?: string } };
export type AiDraftRequest =
	| ({ kind: "reply" | "follow-up"; conversationId: string; messageId?: string; threadMailboxId?: string; automatic?: boolean } & Regeneration)
	| ({ kind: "new"; prompt: string; recipient?: string } & Regeneration)
	| { kind: "refine"; action: AiRefineAction; text: string };
export type AiRefineAction = "shorter" | "warmer" | "more-formal" | "arabic" | "english";

export type BriefLine = { text: string; citations: string[] };
export type BriefContent = { about: BriefLine; owedByUs: BriefLine | null; owedByThem: BriefLine | null; next: BriefLine | null; canUndo?: boolean };
export type BriefEdits = Partial<Record<Exclude<keyof BriefContent, "canUndo">, string>>;
export type AiBrief = { state: "ready"; brief: BriefContent } | { state: "not_needed" } | AiHeld;

export type AiTranslation = { state: "ready"; language: string; text: string; truncated: boolean } | AiHeld;


const aiPath = (mailboxId: string) => `${mailboxPath(mailboxId)}/ai`;

export const aiApi = {
	async draft(mailboxId: string, input: AiDraftRequest, signal?: AbortSignal): Promise<AiDraft | AiHeld> {
		const response = await fetch(`${aiPath(mailboxId)}/draft`, {
			method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify(input), signal,
		});
		if (!response.ok) {
			const failure = (await response.json().catch(() => null)) as { error?: string; code?: string } | null;
			throw new ApiError(response.status, failure?.error ?? response.statusText, failure?.code);
		}
		return response.json() as Promise<AiDraft | AiHeld>;
	},
	brief: (mailboxId: string, conversationId: string, signal?: AbortSignal) =>
		apiRequest<AiBrief>("GET", `${aiPath(mailboxId)}/conversations/${encodeURIComponent(conversationId)}/brief`, undefined, signal),
	correctBrief: (mailboxId: string, conversationId: string, edits: BriefEdits | null, latest: string) =>
		apiRequest<Extract<AiBrief, { state: "ready" }>>("PUT", `${aiPath(mailboxId)}/conversations/${encodeURIComponent(conversationId)}/brief/correction`, { edits, latest }),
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

/** A list's conversations waiting on a reply are the ones opened next: their Briefs are written while the list is read, so each opens whole. */
export function useWarmBriefs(conversations: { mailboxId: string; conversationId: string; latestMessageId: string }[]) {
	const queryClient = useQueryClient();
	const first = conversations.slice(0, 6);
	const key = first.map((entry) => `${entry.mailboxId}/${entry.conversationId}/${entry.latestMessageId}`).join();
	useEffect(() => {
		if (!first.length) return;
		const timer = window.setTimeout(() => {
			for (const { mailboxId, conversationId, latestMessageId } of first) void queryClient.prefetchQuery({
				queryKey: [...aiKeys.brief(mailboxId, conversationId), latestMessageId],
				queryFn: ({ signal }) => aiApi.brief(mailboxId, conversationId, signal),
				staleTime: Number.POSITIVE_INFINITY,
			});
		}, 1_500);
		return () => window.clearTimeout(timer);
	}, [key]);
}

export function useCorrectBrief() {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: ({ mailboxId, conversationId, edits, latest }: { mailboxId: string; conversationId: string; edits: BriefEdits | null; latest: string }) =>
			aiApi.correctBrief(mailboxId, conversationId, edits, latest),
		onSuccess: async (result, { mailboxId, conversationId, latest }) => {
			const queryKey = [...aiKeys.brief(mailboxId, conversationId), latest];
			await queryClient.cancelQueries({ queryKey, exact: true });
			queryClient.setQueryData(queryKey, result);
		},
	});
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

export function useAiDraft() {
	const cache = useQueryClient();
	return useMutation({
		mutationFn: async ({ mailboxId, request, signal }: { mailboxId: string; request: AiDraftRequest; signal?: AbortSignal }): Promise<AiDraft | AiHeld> => {
			if (request.kind === "follow-up" && !request.regeneration && (request.threadMailboxId ?? mailboxId) === mailboxId) {
				// Every Waiting on them list (a mailbox's, All Inboxes') writes the follow-ups for its first rows ahead; one still being written is waited for.
				const lists = cache.getQueryCache().findAll({ queryKey: ["waiting-drafts"] }).filter((query) => query.state.status === "success" || query.state.fetchStatus === "fetching");
				const drafts = await Promise.all(lists.map((query) => cache.fetchQuery(waitingDraftsQuery(query.queryKey)).catch(() => [])));
				const prepared = drafts.flat().find((draft) => draft.mailboxId === mailboxId && draft.id === request.messageId);
				if (prepared) return { state: "ready", text: prepared.text, body: prepared.body, notes: [] };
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
