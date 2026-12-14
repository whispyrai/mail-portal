// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import {
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import api from "~/services/api";
import type { Email } from "~/types";
import { queryKeys } from "./keys";

// ---------- Lists ----------

export interface EmailListPage {
  emails: Email[];
  totalCount: number;
}

/** The newest page of a folder, for readers that only need its head (new-mail toasts). */
export function useEmails(
  mailboxId: string | undefined,
  params: Record<string, string>,
  options?: { enabled?: boolean },
) {
  return useQuery<EmailListPage>({
    queryKey: mailboxId
      ? queryKeys.emails.list(mailboxId, params)
      : ["emails", "_disabled"],
    queryFn: async () => {
      const data = (await api.listEmails(
        mailboxId!,
        params,
      )) as EmailListPage;
      return { emails: data.emails ?? [], totalCount: data.totalCount ?? 0 };
    },
    enabled: Boolean(mailboxId) && (options?.enabled ?? true),
  });
}

export function useEmail(
  mailboxId: string | undefined,
  emailId: string | undefined,
) {
  return useQuery<Email>({
    queryKey:
      mailboxId && emailId
        ? queryKeys.emails.detail(mailboxId, emailId)
        : ["emails", "_disabled_detail"],
    queryFn: ({ signal }) =>
      api.getEmail(mailboxId!, emailId!, { signal }) as Promise<Email>,
    enabled: !!mailboxId && !!emailId,
  });
}

export function useThreadReplies(
  mailboxId: string | undefined,
  threadId: string | undefined | null,
) {
  const qc = useQueryClient();

  return useQuery<Email[]>({
    queryKey:
      mailboxId && threadId
        ? queryKeys.emails.thread(mailboxId, threadId)
        : ["emails", "_disabled_thread"],
    queryFn: async ({ signal }) => {
      // Single request returns every thread email with bounded body previews
      // and attachments. External full bodies load only while their message
      // is selected or expanded.
      const emails = (await api.getThread(mailboxId!, threadId!, {
        signal,
      })) as Email[];

      // Populate individual email detail caches so clicking a thread
      // message in the panel doesn't re-fetch.
      for (const email of emails) if (!email.body_external) keepDetail(qc, mailboxId!, email);

      return emails;
    },
    enabled: !!mailboxId && !!threadId,
  });
}

/** A thread row carries no conversation state (place, owed, seq): it adds to the message's own read, whose state the panel acts from. */
function keepDetail(qc: QueryClient, mailboxId: string, email: Email) {
  qc.setQueryData<Email>(queryKeys.emails.detail(mailboxId, email.id), (held) => (held ? { ...held, ...email } : email));
}

/**
 * A conversation opened by a link starts loading with the page, not after the panel's code and its first read arrive:
 * the message, then its thread, straight into the caches the panel reads.
 */
export function prefetchConversation(qc: QueryClient, mailboxId: string, emailId: string): Promise<unknown> {
  return qc.fetchQuery<Email>({
    queryKey: queryKeys.emails.detail(mailboxId, emailId),
    queryFn: ({ signal }) => api.getEmail(mailboxId, emailId, { signal }) as Promise<Email>,
  }).then((email) => {
    const threadId = email.thread_id ?? email.id;
    return qc.prefetchQuery<Email[]>({
      queryKey: queryKeys.emails.thread(mailboxId, threadId),
      queryFn: async ({ signal }) => {
        const emails = (await api.getThread(mailboxId, threadId, { signal })) as Email[];
        for (const each of emails) if (!each.body_external) keepDetail(qc, mailboxId, each);
        return emails;
      },
    });
  }, () => undefined);
}

// ---------- Mutations ----------

/** Invalidate the email lists after a write settles. */
function useInvalidateEmailData() {
  const qc = useQueryClient();
  return (mailboxId: string) =>
    Promise.all([
      qc.invalidateQueries({ queryKey: ["emails", mailboxId] }),
      qc.invalidateQueries({ queryKey: ["lists"] }),
      qc.invalidateQueries({ queryKey: ["unified-search"] }),
    ]);
}

export function useDiscardDraft() {
  const invalidate = useInvalidateEmailData();
  return useMutation({
    mutationFn: ({
      mailboxId,
      id,
      version,
    }: {
      mailboxId: string;
      id: string;
      version: number;
    }) => api.discardDraft(mailboxId, id, version),
    onSuccess: (_data, { mailboxId }) => invalidate(mailboxId),
  });
}
