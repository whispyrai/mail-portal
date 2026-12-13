// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import {
  type InfiniteData,
  replaceEqualDeep,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import { projectEmailList } from "~/lib/email-list-projection";
import { useCallback } from "react";
import { countDeliveriesNeedingAttention } from "~/lib/send-outcome";
import api from "~/services/api";
import type { Email, OutboundDelivery } from "~/types";
import { inList, useConversationStateVersion, withState } from "./conversations";
import { queryKeys } from "./keys";

// ---------- Lists ----------

export interface EmailListPage {
  emails: Email[];
  totalCount: number;
}
export type EmailListData = InfiniteData<EmailListPage, number>;

/** Rows a work list asks for at a time; the next page loads as the reader nears the end. */
export const LIST_PAGE_SIZE = 50;

const listKey = (mailboxId: string, params: Record<string, string>) =>
  ["emails", mailboxId, "list", params] as const;

/**
 * A folder's conversations, newest first, endlessly scrolled, each drawn with its conversation's state as this tab
 * knows it and kept only while that state still belongs here. The one change feed refreshes it; nothing polls.
 */
export function useEmailList(
  mailboxId: string | undefined,
  params: { folder: string },
  enabled = true,
) {
  const query = { ...params, threaded: "true", limit: String(LIST_PAGE_SIZE) };
  const version = useConversationStateVersion();
  const select = useCallback(
    (data: EmailListData): EmailListData => ({
      ...data,
      pages: projectEmailList(data.pages, (email) => {
        const row = withState(mailboxId!, email);
        return inList(params.folder, row) ? row : null;
      }),
    }),
    [version, mailboxId, params.folder],
  );
  return useInfiniteQuery({
    queryKey: mailboxId ? listKey(mailboxId, query) : ["emails", "_disabled"],
    initialPageParam: 1,
    queryFn: async ({ pageParam, signal }) => {
      const data = (await api.listEmails(
        mailboxId!,
        { ...query, page: String(pageParam) },
        { signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]) },
      )) as EmailListPage;
      return { emails: data.emails ?? [], totalCount: data.totalCount ?? 0 };
    },
    getNextPageParam: (last, pages, lastParam) =>
      pages.reduce((sum, page) => sum + page.emails.length, 0) <
        last.totalCount && last.emails.length > 0
        ? lastParam + 1
        : undefined,
    enabled: Boolean(mailboxId) && enabled,
    select,
    retry: false,
    structuralSharing: shareRowsById,
  });
}

/**
 * The default sharing compares arrays by index, so once a row leaves every row after it becomes a new object and the whole list re-renders.
 * Rows are matched by id instead: an unchanged row keeps its object, and its memoized row skips the render.
 */
function shareRowsById(previous: unknown, next: unknown): EmailListData {
  const data = next as EmailListData;
  if (!previous) return data;
  const before = new Map(
    (previous as EmailListData).pages
      .flatMap((page) => page.emails)
      .map((email) => [email.id, email]),
  );
  return {
    ...data,
    pages: data.pages.map((page) => ({
      ...page,
      emails: page.emails.map((email) =>
        replaceEqualDeep(before.get(email.id), email),
      ),
    })),
  };
}

/** The newest page of a folder, for readers that only need its head (new-mail toasts). */
export function useEmails(
  mailboxId: string | undefined,
  params: Record<string, string>,
  options?: { enabled?: boolean },
) {
  const queryParams = params.folder ? { ...params, threaded: "true" } : params;
  return useQuery<EmailListPage>({
    queryKey: mailboxId
      ? queryKeys.emails.list(mailboxId, queryParams)
      : ["emails", "_disabled"],
    queryFn: async () => {
      const data = (await api.listEmails(
        mailboxId!,
        queryParams,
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

export function useOutboundDeliveries(
  mailboxId: string | undefined,
  emails: Array<Email | string> = [],
  enabled = true,
  includeThreadHighlights = false,
  /** Only a send still waiting on its outcome polls; every other reader is refreshed by the change feed. */
  pollMs?: number,
) {
  const emailIds = emails.map((email) =>
    typeof email === "string" ? email : email.id,
  );
  const threadIds = includeThreadHighlights
    ? [
        ...new Set(
          emails.flatMap((email) =>
            typeof email !== "string" && email.thread_id
              ? [email.thread_id]
              : [],
          ),
        ),
      ]
    : [];
  const emailIdsKey = [...new Set(emailIds)].sort().join(",");
  const threadIdsKey = [...threadIds].sort().join(",");
  return useQuery<OutboundDelivery[]>({
    queryKey: mailboxId
      ? queryKeys.outbound.list(mailboxId, `${emailIdsKey}|${threadIdsKey}`)
      : ["outbound", "_disabled"],
    queryFn: async () =>
      (await api.listOutboundDeliveries(mailboxId!, emailIds, threadIds))
        .deliveries,
    enabled: Boolean(mailboxId) && enabled && emailIds.length > 0,
    refetchInterval: (query) =>
      pollMs && query.state.status !== "error" ? pollMs : false,
  });
}

/** Mailbox-wide delivery snapshot behind the Outbox attention count; the change feed refreshes it. */
export function useOutboundAttentionCount(mailboxId: string | undefined) {
  const { data = [] } = useQuery<OutboundDelivery[]>({
    queryKey: mailboxId
      ? queryKeys.outbound.list(mailboxId, "mailbox")
      : ["outbound", "_disabled_mailbox"],
    queryFn: async () =>
      (await api.listOutboundDeliveries(mailboxId!)).deliveries,
    enabled: Boolean(mailboxId),
  });
  return countDeliveriesNeedingAttention(data);
}

export function useCancelOutboundDelivery() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      mailboxId,
      deliveryId,
    }: {
      mailboxId: string;
      deliveryId: string;
    }) => api.cancelOutboundDelivery(mailboxId, deliveryId),
    onSuccess: (_data, { mailboxId }) => {
      qc.invalidateQueries({ queryKey: ["outbound", mailboxId] });
      qc.invalidateQueries({ queryKey: ["emails", mailboxId] });
    },
  });
}

export function useRetryOutboundDelivery() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      mailboxId,
      deliveryId,
      acknowledgeDuplicateRisk,
    }: {
      mailboxId: string;
      deliveryId: string;
      acknowledgeDuplicateRisk: boolean;
    }) =>
      api.retryOutboundDelivery(
        mailboxId,
        deliveryId,
        acknowledgeDuplicateRisk,
      ),
    onSuccess: (_data, { mailboxId }) => {
      qc.invalidateQueries({ queryKey: ["outbound", mailboxId] });
      qc.invalidateQueries({ queryKey: ["emails", mailboxId] });
    },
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
      for (const email of emails) {
        if (email.body_external) continue;
        qc.setQueryData(queryKeys.emails.detail(mailboxId!, email.id), email);
      }

      return emails;
    },
    enabled: !!mailboxId && !!threadId,
  });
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
        for (const each of emails) if (!each.body_external) qc.setQueryData(queryKeys.emails.detail(mailboxId, each.id), each);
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
      qc.invalidateQueries({ queryKey: ["all-inboxes"] }),
      qc.invalidateQueries({ queryKey: ["waiting"] }),
      qc.invalidateQueries({ queryKey: ["junk"] }),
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
