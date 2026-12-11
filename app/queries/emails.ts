// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import { useKumoToastManager } from "@cloudflare/kumo";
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
import { holdFolderCounts } from "~/lib/folder-counts";
import { Folders, getFolderDisplayName } from "../../shared/folders.ts";
import { mailApi } from "../../shared/mail-api.ts";
import { updateEmailFailureTitle } from "~/lib/conversation-actions";
import { useCallback, useSyncExternalStore } from "react";
import { countDeliveriesNeedingAttention } from "~/lib/send-outcome";
import api from "~/services/api";
import { ApiError } from "~/services/api-request";
import type { Email, OutboundDelivery } from "~/types";
import {
  type BatchTriageCommand,
  MAX_BATCH_TRIAGE_TARGETS,
} from "../../shared/batch-triage";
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

/** A folder's conversations, newest first, endlessly scrolled, with this tab's optimistic changes laid over. The one change feed refreshes it; nothing polls. */
export function useEmailList(
  mailboxId: string | undefined,
  params: { folder: string },
  enabled = true,
) {
  const query = { ...params, threaded: "true", limit: String(LIST_PAGE_SIZE) };
  const version = useSyncExternalStore(
    subscribeOverrides,
    () => overrideVersion,
    () => 0,
  );
  const select = useCallback(
    (data: EmailListData) => applyOverrides(data, mailboxId, params),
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

/**
 * Optimistic rows: a change waiting on the server, applied to every list as it is read, so no refetch can undo it early.
 * `null` hides the row. Each change returns its own undo, which leaves any later change to the same row in place.
 */
type RowChange = (email: Email) => Email | null;
const overrides = new Map<string, RowChange>();
let overrideVersion = 0;
const overrideListeners = new Set<() => void>();
const subscribeOverrides = (listener: () => void) => {
  overrideListeners.add(listener);
  return () => overrideListeners.delete(listener);
};
const bump = () => {
  overrideVersion++;
  for (const listener of overrideListeners) listener();
};

/** Conversations a send of ours is answering right now: they read as Waiting from Send on, as the server says while the reply sits in the Outbox. */
const answering = new Set<string>();
const answered = (email: Email): Email =>
  email.ai_label !== "waiting" && answering.has(email.conversation_id ?? email.thread_id ?? email.id) ? { ...email, ai_label: "waiting" } : email;

/** Mark a conversation answered until the returned call: Undo or a failed send brings its label back as it was. */
export function markAnswering(conversationId: string): () => void {
  answering.add(conversationId);
  bump();
  return () => {
    answering.delete(conversationId);
    bump();
  };
}

export function useRowOverrides() {
  useSyncExternalStore(subscribeOverrides, () => overrideVersion, () => 0);
  return (email: Email) => {
    const change = overrides.get(email.id);
    const row = change ? change(email) : email;
    return row && answered(row);
  };
}

function applyOverrides(data: EmailListData, mailboxId?: string, list?: { folder: string }): EmailListData {
  if (overrides.size === 0 && answering.size === 0) return data;
  const loaded = new Set(data.pages.flatMap((page) => page.emails.map((email) => email.id)));
  let goneElsewhere = 0;
  for (const [id, row] of leaving) {
    if (loaded.has(id) || row.mailboxId !== mailboxId || row.folderId !== list?.folder) continue;
    goneElsewhere++;
  }
  return {
    ...data,
    pages: projectEmailList(data.pages, (email) => {
      const change = overrides.get(email.id);
      const row = change ? change(email) : email;
      return row && answered(row);
    }, goneElsewhere),
  };
}

/** Rows leaving their list through a pending triage, with where they were: a count drops for rows it never loaded. */
const leaving = new Map<string, { mailboxId: string; folderId: string; email?: Email }>();

export function overrideRows(
  ids: Iterable<string>,
  change: RowChange,
): () => void {
  const mine = [...ids];
  for (const id of mine) {
    const before = overrides.get(id);
    overrides.set(
      id,
      before
        ? (email) => {
            const first = before(email);
            return first && change(first);
          }
        : change,
    );
  }
  const set = mine.map((id) => overrides.get(id));
  bump();
  return () => {
    mine.forEach((id, index) => {
      if (overrides.get(id) === set[index]) overrides.delete(id);
    });
    bump();
  };
}

/** Why a write failed, as the server said it, or the house line for no answer at all. */
export function failureReason(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  return "We could not reach the server. Check your connection and try again.";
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

/** Invalidate both the email lists and folder counts after a write settles. */
function useInvalidateEmailData() {
  const qc = useQueryClient();
  return (mailboxId: string) =>
    Promise.all([
      qc.invalidateQueries({ queryKey: ["emails", mailboxId] }),
      qc.invalidateQueries({ queryKey: queryKeys.folders.list(mailboxId) }),
      qc.invalidateQueries({ queryKey: ["all-inboxes"] }),
      qc.invalidateQueries({ queryKey: ["waiting"] }),
      qc.invalidateQueries({ queryKey: ["unified-search"] }),
    ]);
}

/** One-click facts (star, read) change at once, roll back with the reason on failure, and never toast on success. */
export function useUpdateEmail() {
  const qc = useQueryClient();
  const toastManager = useKumoToastManager();
  const invalidate = useInvalidateEmailData();
  return useMutation({
    mutationFn: ({
      mailboxId,
      id,
      data,
    }: {
      mailboxId: string;
      id: string;
      data: Partial<Pick<Email, "read">>;
    }) => api.updateEmail(mailboxId, id, data),
    onMutate: ({ mailboxId, id, data }) => {
      const rollbackRows = overrideRows([id], (email) => ({
        ...email,
        ...data,
        ...(data.read === undefined
          ? {}
          : {
              thread_unread_count: data.read
                ? 0
                : Math.max(1, email.thread_unread_count ?? 1),
            }),
      }));
      const detailKey = queryKeys.emails.detail(mailboxId, id);
      const prevDetail = qc.getQueryData<Email>(detailKey);
      if (prevDetail) qc.setQueryData(detailKey, { ...prevDetail, ...data });
      return { rollbackRows, prevDetail, detailKey };
    },
    onError: (error, { data }, context) => {
      context?.rollbackRows();
      if (context?.prevDetail)
        qc.setQueryData(context.detailKey, context.prevDetail);
      toastManager.add({
        title: updateEmailFailureTitle(data),
        description: failureReason(error),
        variant: "error",
      });
    },
    onSuccess: (_data, { mailboxId }, context) =>
      void invalidate(mailboxId).finally(context.rollbackRows),
  });
}

/** Read or unread for a whole conversation in one folder, shown at once. */
export function useSetConversationRead() {
  const qc = useQueryClient();
  const toastManager = useKumoToastManager();
  const invalidate = useInvalidateEmailData();
  return useMutation({
    mutationFn: ({
      mailboxId,
      conversationId,
      folderId,
      read,
    }: {
      mailboxId: string;
      emailId: string;
      conversationId: string;
      folderId: string;
      read: boolean;
    }) => api.setConversationRead(mailboxId, conversationId, folderId, read),
    onMutate: ({ emailId, read }) => {
      return {
        rollbackRows: overrideRows([emailId], (email) => ({
          ...email,
          read,
          thread_unread_count: read ? 0 : Math.max(1, email.thread_count ?? 1),
        })),
      };
    },
    onError: (error, { read }, context) => {
      context?.rollbackRows();
      toastManager.add({
        title: updateEmailFailureTitle({ read }),
        description: failureReason(error),
        variant: "error",
      });
    },
    onSuccess: (_data, { mailboxId }, context) =>
      void invalidate(mailboxId).finally(context.rollbackRows),
  });
}

export type TriageKind = "archive" | "trash" | "move" | "later";

/** One row a triage action acts on, with what the server needs to act on its whole conversation. */
export function triageTarget(email: Email, folderId: string) {
  const conversationId = email.conversation_id ?? email.thread_id ?? null;
  return {
    emailId: email.id,
    /** The row as the list showed it, so a pending Later can be drawn where it is going. */
    row: email as Email | undefined,
    folderId,
    unreadCount: email.thread_unread_count ?? Number(!email.read),
    conversationId:
      conversationId && (email.thread_count ?? 1) > 1 ? conversationId : null,
  };
}
export type TriageTarget = Omit<ReturnType<typeof triageTarget>, "unreadCount" | "row"> & {
  /** In a list across mailboxes, the row's own mailbox; else the request's. */
  mailboxId?: string;
  unreadCount?: number;
  row?: Email;
  /** Messages that opening the conversation marked read: Undo makes them unread again. */
  unreadBeforeOpen?: string[];
};

export type TriageRequest = {
  mailboxId: string;
  targets: TriageTarget[];
  kind: TriageKind;
  /** Where "move" sends the rows. */
  toFolderId?: string;
  /** When "later" brings them back, and whether only when nobody replied. */
  until?: string;
  onlyIfNoReply?: boolean;
  /** The toast line, e.g. "Archived" or "Later: Sun, Dec 13, 9:00 AM". */
  done: string;
  /** After Undo puts the rows back: the list picks them again. */
  onUndo?(): void;
};

const UNDO_MS = 5_000;
/** Writes still inside their undo window, flushed at once if the page goes away. */
const held = new Set<() => void>();
/** Later requests still inside their Undo window or awaiting the refetch that brings them into the Later list. */
const pendingLater = new Set<TriageRequest>();

export type PendingLater = { row: Email; until?: string; onlyIfNoReply?: boolean };

/** Later entries the list does not have yet: shown at once, gone on Undo or failure, and merged once fetched. */
export function usePendingLater(mailboxId: string | undefined): PendingLater[] {
  useSyncExternalStore(subscribeOverrides, () => overrideVersion, () => 0);
  return [...pendingLater]
    .filter((request) => request.mailboxId === mailboxId)
    .flatMap((request) => request.targets.flatMap((target) =>
      target.row ? [{ row: target.row, until: request.until, onlyIfNoReply: request.onlyIfNoReply }] : []));
}
if (typeof window !== "undefined") {
  const flushAll = () => {
    for (const flush of [...held]) flush();
  };
  window.addEventListener("pagehide", flushAll);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flushAll();
  });
}

const HANDLED_KEY = "mail-portal.handled";
const today = () => new Date().toDateString();

/** Conversations this person archived, deleted, moved or put away today, for the Inbox Zero line. */
export function handledToday(): number {
  try {
    const stored = JSON.parse(localStorage.getItem(HANDLED_KEY) ?? "null") as {
      day: string;
      count: number;
    } | null;
    return stored?.day === today() ? stored.count : 0;
  } catch {
    return 0;
  }
}

function countHandled(count: number) {
  try {
    localStorage.setItem(
      HANDLED_KEY,
      JSON.stringify({ day: today(), count: handledToday() + count }),
    );
  } catch {
    // Private browsing keeps no count; the milestone still shows.
  }
}

async function writeTriage(request: TriageRequest): Promise<void> {
  const { mailboxId, kind } = request;
  if (kind === "later") {
    await Promise.all(
      request.targets.map((target) =>
        mailApi.setLater(mailboxId, {
          conversationId: target.conversationId ?? target.emailId,
          emailId: target.emailId,
          folderId: target.folderId,
          until: request.until!,
          onlyIfNoReply: request.onlyIfNoReply,
        }),
      ),
    );
    return;
  }
  if (kind === "move") {
    await Promise.all(
      request.targets.map((target) =>
        api.moveEmail(mailboxId, target.emailId, request.toFolderId!),
      ),
    );
    return;
  }
  const [one] = request.targets;
  if (request.targets.length === 1 && !one.conversationId) {
    if (kind === "archive")
      await api.moveEmail(mailboxId, one.emailId, Folders.ARCHIVE);
    else await api.deleteEmail(mailboxId, one.emailId);
    return;
  }
  for (
    let start = 0;
    start < request.targets.length;
    start += MAX_BATCH_TRIAGE_TARGETS
  ) {
    const chunk = request.targets.slice(
      start,
      start + MAX_BATCH_TRIAGE_TARGETS,
    );
    const result = await api.batchTriage(mailboxId, {
      action: kind,
      targets: chunk.map((target) => ({
        emailId: target.emailId,
        folderId: target.folderId,
        ...(target.conversationId
          ? { conversationId: target.conversationId }
          : {}),
      })),
    });
    if (result.failedCount > 0)
      throw new Error(
        `${result.failedCount} of ${result.requestedCount} could not be changed.`,
      );
  }
}

/**
 * Archive, Delete, Move and Later: the rows leave the list at once, a toast offers Undo for five seconds,
 * then the write goes out. Undo puts the rows back without writing; a failed write puts them back and says why.
 */
export function useTriage() {
  const qc = useQueryClient();
  const toastManager = useKumoToastManager();
  const invalidate = useInvalidateEmailData();
  const updateEmail = useUpdateEmail();
  return (request: TriageRequest) => {
    // A list across mailboxes sends one request: each mailbox writes its own rows, under one toast.
    const boxes = new Map<string, TriageTarget[]>();
    for (const target of request.targets) {
      const box = target.mailboxId ?? request.mailboxId;
      boxes.set(box, [...(boxes.get(box) ?? []), target]);
    }
    const parts: TriageRequest[] = [...boxes].map(([mailboxId, targets]) => ({ ...request, mailboxId, targets }));
    // Later on sent mail keeps it in Sent; everything else leaves the list it was in.
    const stays =
      request.kind === "later" &&
      request.targets.every((target) => target.folderId === Folders.SENT);
    if (!stays) for (const part of parts) for (const target of part.targets) leaving.set(target.emailId, { mailboxId: part.mailboxId, folderId: target.folderId, email: target.row });
    const hideRows = stays
      ? () => {}
      : overrideRows(
          request.targets.map((target) => target.emailId),
          () => null,
        );
    const rollbackRows = () => {
      for (const target of request.targets) leaving.delete(target.emailId);
      hideRows();
    };
    const to = request.kind === "archive" ? Folders.ARCHIVE : request.kind === "trash" ? Folders.TRASH : request.kind === "move" ? request.toFolderId : undefined;
    const restores = parts.map((part) => holdFolderCounts(part.mailboxId, stays ? [] : part.targets.flatMap((target) => {
      // A folder counts unread conversations, and the Inbox only those on its People tab.
      const unread = (folder: string) => Number(Boolean(target.unreadCount));
      return [{ folder: target.folderId, count: -unread(target.folderId) }, ...(to ? [{ folder: to, count: unread(to) }] : [])];
    })));
    const isLater = request.kind === "later";
    if (isLater) { for (const part of parts) pendingLater.add(part); bump(); }
    const settleLater = () => {
      let settled = false;
      for (const part of parts) settled = pendingLater.delete(part) || settled;
      if (settled) bump();
    };
    const rollback = () => { rollbackRows(); for (const restore of restores) restore(); };
    let toastId = "";
    // The write goes out when the Undo toast goes away (its own timer, its close, or the page leaving), never
    // while it is still on screen: a toast held open by a hover still means nothing has been written.
    const flush = () => {
      if (!held.delete(flush)) return;
      if (toastId) toastManager.close(toastId);
      Promise.all(parts.map(writeTriage)).then(
        () => {
          countHandled(request.targets.length);
          void Promise.all(parts.map((part) => invalidate(part.mailboxId))).finally(rollback);
          if (isLater) void qc.invalidateQueries({ queryKey: ["later"] }).finally(settleLater);
        },
        (error: unknown) => {
          rollback();
          settleLater();
          toastManager.add({
            title: TRIAGE_FAILED[request.kind],
            description: failureReason(error),
            variant: "error",
          });
          for (const part of parts) void invalidate(part.mailboxId);
        },
      );
    };
    held.add(flush);
    // The toast mounts after the first paint so the row leaves at once.
    requestAnimationFrame(() =>
      setTimeout(() => {
        if (!held.has(flush)) return;
        toastId = toastManager.add({
          title: request.done,
          timeout: UNDO_MS,
          onClose: flush,
          actions: [
            {
              children: "Undo",
              variant: "secondary" as const,
              size: "sm" as const,
              onClick: () => {
                if (!held.delete(flush)) return;
                rollback();
                settleLater();
                for (const part of parts)
                  for (const id of part.targets.flatMap((target) => target.unreadBeforeOpen ?? []))
                    updateEmail.mutate({ mailboxId: part.mailboxId, id, data: { read: false } });
                toastManager.close(toastId);
                request.onUndo?.();
                const from = request.targets[0]?.folderId;
                toastManager.add({ title: stays ? "Later canceled" : `Moved back to ${getFolderDisplayName(from ?? Folders.INBOX)}` });
              },
            },
          ],
        });
      }),
    );
  };
}

const TRIAGE_FAILED: Record<TriageKind, string> = {
  archive: "Couldn’t archive the conversation",
  trash: "Couldn’t move the conversation to Trash",
  move: "Couldn’t move the conversation",
  later: "Couldn’t set Later",
};

/** Bring a conversation back from Later now. */
export function useClearLater() {
  const invalidate = useInvalidateEmailData();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      mailboxId,
      conversationId,
    }: {
      mailboxId: string;
      conversationId: string;
    }) => mailApi.clearLater(mailboxId, conversationId),
    onSettled: (_data, _error, { mailboxId }) => {
      invalidate(mailboxId);
      qc.invalidateQueries({ queryKey: ["later"] });
    },
  });
}

export function useBatchTriage() {
  const invalidate = useInvalidateEmailData();
  return useMutation({
    mutationFn: ({
      mailboxId,
      command,
    }: {
      mailboxId: string;
      command: BatchTriageCommand;
    }) => api.batchTriage(mailboxId, command),
    onSettled: (_data, _error, { mailboxId }) => invalidate(mailboxId),
  });
}

export function useRestoreEmail() {
  const invalidate = useInvalidateEmailData();
  return useMutation({
    mutationFn: ({ mailboxId, id }: { mailboxId: string; id: string }) =>
      api.restoreEmail(mailboxId, id),
    onSuccess: (_data, { mailboxId }) => invalidate(mailboxId),
  });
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
