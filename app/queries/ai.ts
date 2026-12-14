import type { AiDraftParts } from "../../shared/ai-draft-parts.ts";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { ApiError, apiRequest, mailboxPath } from "../../shared/api-request.ts";

/** The AI answers a paused budget or an ungrounded ask as HTTP 200 with its own words for the control it disables. */
export type AiHeld = { state: "budget_paused" | "unsupported"; message: string };
export type DraftHold = AiHeld | { state: "nothing_to_answer"; message: string; canWriteAnyway: boolean };

export type AiDraft = { state: "ready"; parts: AiDraftParts; text: string; language: string; subject?: string; notes: { label: string; value: string }[] };
type Regeneration = { regeneration?: { id: string } };
/** What a composer asks for. A new message or a rewrite answers no conversation: its operation is about the composer's draft. */
export type AiDraftAsk =
	| ({ kind: "reply" | "follow-up"; conversationId: string; messageId?: string; threadMailboxId?: string; note?: string } & Regeneration)
	| ({ kind: "new"; prompt: string; recipient?: string } & Regeneration)
	| { kind: "refine"; action: AiRefineAction; text: string };
export type AiDraftRequest = AiDraftAsk & { composeId?: string };
export type AiRefineAction = "shorter" | "warmer" | "more-formal" | "arabic" | "english";

export type BriefLine = { text: string; citations: string[]; spans?: { messageId?: string; text: string; start?: number; end?: number }[] };
export type BriefContent = { about: BriefLine; context?: BriefLine[]; owedByUs: BriefLine | null; owedByThem: BriefLine | null; next: BriefLine | null; commitments?: { us: BriefLine[]; them: BriefLine[] } };
export type AiBrief = { state: "ready"; brief: BriefContent } | { state: "not_needed" } | AiHeld;

export type AiTranslation = { state: "ready"; language: string; text: string; truncated: boolean } | AiHeld;


const aiPath = (mailboxId: string) => `${mailboxPath(mailboxId)}/ai`;

export const aiApi = {
	async draft(mailboxId: string, input: AiDraftRequest, signal?: AbortSignal, progress?: (text: string, parts: AiDraftParts) => void): Promise<AiDraft | DraftHold> {
		const response = await fetch(`${aiPath(mailboxId)}/draft`, {
			method: "POST", credentials: "same-origin", headers: { "content-type": "application/json", accept: "application/x-ndjson" },
			body: JSON.stringify(input), signal,
		});
		if (!response.ok) {
			const failure = (await response.json().catch(() => null)) as { error?: string; code?: string } | null;
			throw new ApiError(response.status, failure?.error ?? response.statusText, failure?.code);
		}
		if (!response.headers.get("content-type")?.startsWith("application/x-ndjson")) {
			return response.json() as Promise<AiDraft | DraftHold>;
		}
		if (!response.body) throw new Error("Missing draft stream");
		const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
		let pending = "";
		let finished = false;
		try {
			while (true) {
				const chunk = await reader.read();
				if (chunk.done) throw new Error("The draft stream ended early");
				const lines = (pending + chunk.value).split("\n");
				pending = lines.pop()!;
				for (const line of lines) {
					if (!line) continue;
					const event = JSON.parse(line) as AiDraft | DraftHold | { state: "writing"; text: string; parts: AiDraftParts } | { status: number; error: string };
					if ("status" in event) {
						finished = true;
						throw new ApiError(event.status, event.error);
					}
					if (event.state !== "writing") {
						finished = true;
						return event;
					}
					progress?.(event.text, event.parts);
				}
			}
		} finally {
			if (!finished) await reader.cancel().catch(() => undefined);
			reader.releaseLock();
		}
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
		// A Brief that takes too long is an error like any other: Retry Brief. Its operation row tells every other tab.
		queryFn: ({ signal }) => aiApi.brief(mailboxId!, conversationId!, AbortSignal.any([signal, AbortSignal.timeout(14_000)])),
		enabled: Boolean(mailboxId && conversationId),
		staleTime: Number.POSITIVE_INFINITY,
		// New mail in the same conversation keeps the Brief on screen while it is rewritten, so nothing blinks out and back.
		placeholderData: (previous, previousQuery) => previousQuery?.queryKey[1] === mailboxId && previousQuery?.queryKey[3] === conversationId ? previous : undefined,
		retry: false,
	});
}

/**
 * Whether this conversation shows a Brief, answered at once without the model ("none" or "shown"). A Brief already
 * written comes with the answer and fills the Brief's own query, so it shows with the conversation.
 */
export function useBriefSlot(mailboxId: string | undefined, conversationId: string | undefined, latestMessageId: string | undefined) {
	const queryClient = useQueryClient();
	return useQuery({
		queryKey: [...aiKeys.brief(mailboxId ?? "", conversationId ?? ""), latestMessageId ?? "", "slot"],
		queryFn: async ({ signal }) => {
			const answer = await apiRequest<AiBrief | { state: "writing" }>("GET", `${aiPath(mailboxId!)}/conversations/${encodeURIComponent(conversationId!)}/brief?cached=1`, undefined, signal)
				// Not knowing is not "no Brief": its room is kept and the Brief's own read says what happened.
				.catch((): { state: "writing" } => ({ state: "writing" }));
			if (answer.state !== "writing") queryClient.setQueryData([...aiKeys.brief(mailboxId!, conversationId!), latestMessageId ?? ""], answer);
			return answer.state === "not_needed" ? "none" as const : "shown" as const;
		},
		enabled: Boolean(mailboxId && conversationId),
		staleTime: Number.POSITIVE_INFINITY,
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

export function usePreparedReply(mailboxId: string, conversationId?: string, messageId?: string) {
	return useQuery({
		queryKey: ["ai", mailboxId, "prepared-reply", conversationId, messageId],
		queryFn: ({ signal }) => apiRequest<AiDraft | null>("GET",
			`${aiPath(mailboxId)}/conversations/${encodeURIComponent(conversationId!)}/prepared-reply?${new URLSearchParams({ messageId: messageId! })}`,
			undefined, signal),
		enabled: Boolean(mailboxId && conversationId && messageId),
		staleTime: 0,
		gcTime: 0,
		retry: false,
	});
}

export function useAiDraft() {
	return useMutation({
		mutationFn: ({ mailboxId, request, signal, progress }: {
			mailboxId: string; request: AiDraftRequest; signal?: AbortSignal; progress?: (text: string, parts: AiDraftParts) => void;
		}) => aiApi.draft(mailboxId, request, signal, progress),
	});
}
