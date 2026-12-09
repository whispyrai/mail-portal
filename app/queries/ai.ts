import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ApiError, apiRequest, mailboxPath } from "../../shared/api-request.ts";

/** The AI answers a paused budget or an ungrounded ask as HTTP 200 with its own words for the control it disables. */
export type AiHeld = { state: "budget_paused" | "unsupported"; message: string };

export type AiDraft = { state: "ready"; body: string; text: string; signature: string; subject?: string; notes: { label: string; value: string }[] };
type Regeneration = { regeneration?: { id: string; previous?: string } };
export type AiDraftRequest =
	| ({ kind: "reply" | "follow-up"; conversationId: string; messageId?: string; threadMailboxId?: string } & Regeneration)
	| ({ kind: "new"; prompt: string; recipient?: string } & Regeneration)
	| { kind: "refine"; action: AiRefineAction; text: string };
export type AiRefineAction = "shorter" | "warmer" | "more-formal" | "arabic" | "english";

export type BriefLine = { text: string; citations: string[] };
export type AiBrief = { state: "ready"; brief: { about: BriefLine; owedByUs: BriefLine | null; owedByThem: BriefLine | null; next: BriefLine | null } } | { state: "not_needed" } | AiHeld;

export type AiTranslation = { state: "ready"; language: string; text: string; truncated: boolean } | AiHeld;

export type SenderTrust = "verified_meta" | "suspected_phishing" | "reported" | null;

const aiPath = (mailboxId: string) => `${mailboxPath(mailboxId)}/ai`;

export const aiApi = {
	trust: (mailboxId: string, messageId: string) =>
		apiRequest<{ trust: SenderTrust }>("GET", `${aiPath(mailboxId)}/messages/${encodeURIComponent(messageId)}/trust`),
	reportPhishing: (mailboxId: string, messageId: string) =>
		apiRequest<{ state: "reported"; previousFolderId: string | null }>("POST", `${aiPath(mailboxId)}/messages/${encodeURIComponent(messageId)}/report-phishing`),
	/** The body arrives as it is written (onText gets the text so far), then the checked draft that is kept. */
	async draft(mailboxId: string, input: AiDraftRequest, onText?: (text: string) => void): Promise<AiDraft | AiHeld> {
		const response = await fetch(`${aiPath(mailboxId)}/draft`, {
			method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify(input),
		});
		if (!response.ok || !response.body) {
			const failure = (await response.json().catch(() => null)) as { error?: string; code?: string } | null;
			throw new ApiError(response.status, failure?.error ?? response.statusText, failure?.code);
		}
		const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
		let text = "";
		let pending = "";
		for (let part = await reader.read(); !part.done; part = await reader.read()) {
			const lines = (pending + part.value).split("\n");
			pending = lines.pop() ?? "";
			for (const line of lines) {
				const event = JSON.parse(line) as AiDraft | AiHeld | { state?: undefined; delta?: string; text?: string; error?: string; status: number };
				if (event.state) return event;
				if (event.error) throw new ApiError(event.status, event.error);
				text = event.text ?? text + event.delta;
				onText?.(text);
			}
		}
		throw new ApiError(502, "AI is temporarily unavailable");
	},
	brief: (mailboxId: string, conversationId: string) =>
		apiRequest<AiBrief>("GET", `${aiPath(mailboxId)}/conversations/${encodeURIComponent(conversationId)}/brief`),
	correctBrief: (mailboxId: string, conversationId: string, correction: string) =>
		apiRequest<{ state: "saved" }>("PUT", `${aiPath(mailboxId)}/conversations/${encodeURIComponent(conversationId)}/brief/correction`, { correction }),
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
		queryFn: () => aiApi.brief(mailboxId!, conversationId!),
		enabled: Boolean(mailboxId && conversationId),
		staleTime: Number.POSITIVE_INFINITY,
		retry: false,
	});
}

export function useCorrectBrief() {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: ({ mailboxId, conversationId, correction }: { mailboxId: string; conversationId: string; correction: string }) =>
			aiApi.correctBrief(mailboxId, conversationId, correction),
		onSuccess: (_result, { mailboxId, conversationId }) =>
			queryClient.invalidateQueries({ queryKey: aiKeys.brief(mailboxId, conversationId) }),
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
	return useMutation({
		mutationFn: ({ mailboxId, request, onText }: { mailboxId: string; request: AiDraftRequest; onText?: (text: string) => void }) =>
			aiApi.draft(mailboxId, request, onText),
	});
}
