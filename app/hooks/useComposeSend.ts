// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

/**
 * Sending from the composer: the missing-attachment check, the last draft save, and the enqueue (reply, forward, new, or
 * from another mailbox). The send's operation row comes back with it; its toast and rows are views of that row.
 */
import { useKumoToastManager } from "@cloudflare/kumo";
import { type FormEvent, type RefObject, useEffect, useState } from "react";
import { toEmailListValue } from "~/lib/utils";
import { sendableRecipients } from "../../shared/recipient-addresses";
import { useForwardEmail, useReplyToEmail, useSendEmail } from "~/queries/compose";
import type { ComposeOptions } from "~/hooks/useUIStore";
import { useQueryClient } from "@tanstack/react-query";
import { learnOperations } from "~/queries/operations";
import type { AttachmentRef, Mailbox, OutboundEnqueueResponse } from "~/types";
import type { LogicalSendIdentity } from "~/lib/compose-send-identity";
import { planComposeEnqueueResult } from "~/lib/outbound-enqueue-outcome";
import { composeDeliveryPersistenceKey, planComposeSend, type ComposeDeliverySnapshot } from "~/lib/compose-delivery";
import { composeDraftIsDirty, type ComposeDraftLifecycle } from "~/lib/compose-draft-lifecycle";

export interface ConfirmedDraft {
  identity: { id: string; version: number } | null;
  attachmentRefs: AttachmentRef[];
}

type PendingMissingAttachment = {
  fingerprint: string;
  scheduledFor?: string;
};

export function useComposeSend({ currentMailbox, composeMailboxId, threadMailboxId, leftOriginMailbox, composeOptions, snapshotRef, lifecycleRef, draftIdentityRef, sendIdentityRef, hasUnpersistedInitialDraft, observeLatestRevision, saveCurrentDraft, finishClose, setError }: {
  currentMailbox: Mailbox | undefined;
  composeMailboxId: string | undefined;
  /** Where the conversation being answered lives; From may be another mailbox. */
  threadMailboxId: string | undefined;
  leftOriginMailbox: boolean;
  composeOptions: ComposeOptions;
  snapshotRef: RefObject<ComposeDeliverySnapshot>;
  lifecycleRef: RefObject<ComposeDraftLifecycle>;
  draftIdentityRef: RefObject<ConfirmedDraft["identity"]>;
  sendIdentityRef: RefObject<LogicalSendIdentity>;
  hasUnpersistedInitialDraft: boolean;
  observeLatestRevision(): number;
  saveCurrentDraft(force?: boolean): Promise<ConfirmedDraft>;
  finishClose(): void;
  setError(message: string | null): void;
}) {
  const toastManager = useKumoToastManager();
  const queryClient = useQueryClient();
  const sendEmailMutation = useSendEmail();
  const replyMutation = useReplyToEmail();
  const forwardMutation = useForwardEmail();
  const [isSending, setIsSending] = useState(false);
  const [pendingMissingAttachment, setPendingMissingAttachment] = useState<PendingMissingAttachment | null>(null);
  // A form opening afresh has no send waiting on the missing-attachment question.
  useEffect(() => setPendingMissingAttachment(null), [composeOptions]);

  const performSend = async (
    scheduledFor: string | undefined,
    attachmentRefs: AttachmentRef[],
  ) => {
    if (!currentMailbox || !composeMailboxId) return;
    setIsSending(true);
    try {
      observeLatestRevision();
      const needsDraftFlush =
        composeDraftIsDirty(lifecycleRef.current) ||
        lifecycleRef.current.phase === "saving" ||
        lifecycleRef.current.phase === "failed" ||
        (hasUnpersistedInitialDraft && !draftIdentityRef.current);
      let confirmedDraft = needsDraftFlush
        ? await saveCurrentDraft()
        : {
            identity: draftIdentityRef.current,
            attachmentRefs,
          };
      const fromName = currentMailbox.settings?.fromName || currentMailbox.name;
      const from =
        fromName && fromName !== currentMailbox.email
          ? { email: currentMailbox.email, name: fromName }
          : currentMailbox.email;
      const mode = composeOptions.mode;
      const originalId =
        composeOptions.originalEmail?.id || composeOptions.draftEmail?.in_reply_to;
      const enqueueConfirmedDraft = async (
        draft: ConfirmedDraft,
      ): Promise<OutboundEnqueueResponse> => {
        const finalSnapshot = snapshotRef.current;
        const recipients = sendableRecipients(finalSnapshot);

        const sendPayload = {
          source_draft_id: draft.identity?.id,
          source_draft_version: draft.identity?.version,
          to: toEmailListValue(recipients.to),
          cc: toEmailListValue(recipients.cc),
          bcc: toEmailListValue(recipients.bcc),
          from,
          subject: finalSnapshot.subject,
          html: finalSnapshot.body,
          attachments: draft.attachmentRefs,
          ...(!leftOriginMailbox && composeOptions.correctsEmailId ? {
            corrects_email_id: composeOptions.correctsEmailId,
            thread_id: composeOptions.draftEmail?.thread_id ?? undefined,
          } : {}),
          ...(scheduledFor ? { scheduled_for: scheduledFor } : {}),
        };
        const sendPersistenceKey = draft.identity
          ? composeDeliveryPersistenceKey({
              mailboxId: composeMailboxId,
              draftId: draft.identity.id,
              draftVersion: draft.identity.version,
              scheduledFor,
              mode,
              originalEmailId: composeOptions.originalEmail?.id,
            })
          : undefined;
        const emailData = {
          ...sendPayload,
          idempotency_key: sendIdentityRef.current.keyFor(
            sendPayload,
            sendPersistenceKey,
          ),
        };
        // From another mailbox the message it answers is not there, so it goes as new mail
        // that still threads for the recipient.
        if (leftOriginMailbox) {
          const original = mode === "reply" || mode === "reply-all" ? composeOptions.originalEmail : null;
          return sendEmailMutation.mutateAsync({
            mailboxId: composeMailboxId,
            threadMailboxId,
            email: { ...emailData, ...(original ? { ...replyHeaders(original), thread_mailbox_id: threadMailboxId } : {}) },
          });
        }
        if ((mode === "reply" || mode === "reply-all") && originalId) {
          return replyMutation.mutateAsync({
            mailboxId: composeMailboxId,
            emailId: originalId,
            email: emailData,
          });
        }
        if (mode === "forward" && originalId) {
          return forwardMutation.mutateAsync({
            mailboxId: composeMailboxId,
            emailId: originalId,
            email: emailData,
          });
        }
        return sendEmailMutation.mutateAsync({
          mailboxId: composeMailboxId,
          email: emailData,
        });
      };
      let result = await enqueueConfirmedDraft(confirmedDraft);
      let enqueuePlan = planComposeEnqueueResult(result);
      if (enqueuePlan.action === "renew_revision_and_resend") {
        confirmedDraft = await saveCurrentDraft(true);
        result = await enqueueConfirmedDraft(confirmedDraft);
        enqueuePlan = planComposeEnqueueResult(result);
      }
      if (enqueuePlan.action !== "finish") {
        const message = enqueuePlan.action === "block"
          ? enqueuePlan.message
          : "A prior delivery still owns this draft revision. Review it before sending again.";
        setError(message);
        toastManager.add({ title: message, variant: "error" });
        return;
      }
      // The composer unmounts on the next line; the send lives on as its operation row.
      if (result.operation) learnOperations(queryClient, composeMailboxId, [result.operation]);
      finishClose();
    } catch (sendError) {
      const message =
        sendError instanceof Error ? sendError.message : "Failed to send email.";
      setError(message);
      toastManager.add({ title: message, variant: "error" });
    } finally {
      setIsSending(false);
    }
  };

  const requestSend = async (
    scheduledFor?: string,
    confirmedMissingAttachmentFingerprint?: string,
  ) => {
    if (isSending) return;
    setError(null);
    if (!currentMailbox || !composeMailboxId) {
      setError("No mailbox selected.");
      return;
    }
    const plan = planComposeSend({
      snapshot: snapshotRef.current,
      scheduledFor,
      confirmedMissingAttachmentFingerprint,
    });
    if (plan.action === "error") {
      setPendingMissingAttachment(null);
      setError(plan.message);
      return;
    }
    if (plan.action === "confirm-missing-attachment") {
      setPendingMissingAttachment({ fingerprint: plan.fingerprint, scheduledFor });
      return;
    }

    setPendingMissingAttachment(null);
    await performSend(scheduledFor, plan.attachmentRefs);
  };

  return {
    isSending,
    handleSend(e: FormEvent, scheduledFor?: string) {
      e.preventDefault();
      void requestSend(scheduledFor);
    },
    isMissingAttachmentWarningOpen: Boolean(pendingMissingAttachment),
    confirmMissingAttachment() {
      const pending = pendingMissingAttachment;
      if (!pending) return;
      setPendingMissingAttachment(null);
      void requestSend(pending.scheduledFor, pending.fingerprint);
    },
    cancelMissingAttachment: () => setPendingMissingAttachment(null),
  };
}

/** What makes a reply sent from another mailbox land in the same conversation for the person who gets it. */
function replyHeaders(original: { message_id?: string | null; email_references?: string | null }) {
  if (!original.message_id) return {};
  let earlier: string[] = [];
  try {
    const parsed: unknown = JSON.parse(original.email_references ?? "[]");
    if (Array.isArray(parsed)) earlier = parsed.filter((entry): entry is string => typeof entry === "string" && entry.length > 0);
  } catch {
    // Unreadable references leave just the message being answered.
  }
  return { in_reply_to: original.message_id, references: [...earlier, original.message_id] };
}
