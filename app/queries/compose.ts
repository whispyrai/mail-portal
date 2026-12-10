import { composeApi } from "~/services/compose-api";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { AttachmentRef, Email } from "~/types";
import { queryKeys } from "./keys";

export type DraftSave = {
	to?: string;
	cc?: string;
	bcc?: string;
	subject?: string;
	body: string;
	in_reply_to?: string;
	thread_id?: string;
	draft_id?: string;
	draft_version?: number;
	draft_create_key?: string;
	draft_save_key?: string;
	attachments?: AttachmentRef[];
};

/** Accepted sends change the lists and counts at once; the change feed carries the rest. */
function useRefreshAfterSend() {
	const qc = useQueryClient();
	return (mailboxId: string) =>
		Promise.all([
			qc.invalidateQueries({ queryKey: ["emails", mailboxId] }),
			qc.invalidateQueries({ queryKey: queryKeys.folders.list(mailboxId) }),
		]);
}

/** Autosave runs every few hundred milliseconds while typing, so it fetches nothing: the saved draft it returns replaces the open copy, and the change feed brings the Drafts list along. */
export function useSaveDraft() {
	const qc = useQueryClient();
	return useMutation({
		mutationFn: ({ mailboxId, draft }: { mailboxId: string; draft: DraftSave }) => composeApi.saveDraft(mailboxId, draft),
		onSuccess: (saved, { mailboxId }) => {
			qc.setQueryData<Email>(queryKeys.emails.detail(mailboxId, saved.id), (open) => open && { ...open, ...saved });
			if (saved.thread_id) qc.setQueryData<Email[]>(queryKeys.emails.thread(mailboxId, saved.thread_id), (thread) => {
				if (!thread) return thread;
				if (thread.some((message) => message.id === saved.id)) {
					return thread.map((message) => message.id === saved.id ? { ...message, ...saved } : message);
				}
				return [...thread, saved];
			});
		},
	});
}

export function useSendEmail() {
	const refresh = useRefreshAfterSend();
	return useMutation({
		mutationFn: ({ mailboxId, email }: { mailboxId: string; email: unknown; threadMailboxId?: string }) => composeApi.sendEmail(mailboxId, email),
		onSuccess: (_data, { mailboxId, threadMailboxId }) => Promise.all([refresh(mailboxId), threadMailboxId && refresh(threadMailboxId)]),
	});
}

export function useReplyToEmail() {
	const refresh = useRefreshAfterSend();
	return useMutation({
		mutationFn: ({ mailboxId, emailId, email }: { mailboxId: string; emailId: string; email: unknown }) => composeApi.replyToEmail(mailboxId, emailId, email),
		onSuccess: (_data, { mailboxId }) => refresh(mailboxId),
	});
}

export function useForwardEmail() {
	const refresh = useRefreshAfterSend();
	return useMutation({
		mutationFn: ({ mailboxId, emailId, email }: { mailboxId: string; emailId: string; email: unknown }) => composeApi.forwardEmail(mailboxId, emailId, email),
		onSuccess: (_data, { mailboxId }) => refresh(mailboxId),
	});
}
