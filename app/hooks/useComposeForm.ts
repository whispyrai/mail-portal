// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import { useKumoToastManager } from "@cloudflare/kumo";
import { useQueryClient } from "@tanstack/react-query";
import {
  type FormEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { getNonInlineAttachments, toEmailListValue } from "~/lib/utils";
import { parseRecipientText, sendableRecipients } from "../../shared/recipient-addresses";
import { useDiscardDraft } from "~/queries/emails";
import {
  useForwardEmail,
  useReplyToEmail,
  useSaveDraft,
  useSendEmail,
} from "~/queries/compose";
import { useMailbox } from "~/queries/mailboxes";
import { useMailboxSignatureSettings } from "~/queries/mailbox-signature-settings";
import { useUIStore } from "~/hooks/useUIStore";
import { useAttachments } from "~/hooks/useAttachments";
import type { AttachmentRef, Mailbox, OutboundEnqueueResponse } from "~/types";
import { queryKeys } from "~/queries/keys";
import { LogicalSendIdentity } from "~/lib/compose-send-identity";
import { planComposeEnqueueResult } from "~/lib/outbound-enqueue-outcome";
import {
	composeDeliveryPersistenceKey,
	planComposeSend,
} from "~/lib/compose-delivery";
import {
  insertComposeSignature,
  insertComposeSignatureManually,
  planDelayedComposeSignature,
  localizeComposeSignature,
  removeComposeSignatures,
  replaceWithAiDraft,
} from "~/lib/compose-signature";
import { ApiError } from "~/services/api-request";
import type { MailboxSignature } from "../../shared/mailbox-signature-settings";
import {
	composeRecoveryLifecycleForRender,
	peekComposeRecovery,
  readComposeRecovery,
	restoredComposeLifecycle,
  writeComposeRecovery,
} from "~/lib/compose-recovery";
import {
  evaluateComposeAttachments,
  evaluateStoredDraftAttachments,
  type ComposeAttachmentRecord,
} from "~/lib/compose-attachment-policy";
import { removeManagedInlineImageNodes } from "~/lib/compose-inline-images";
import {
  composeDraftFingerprint,
  composeDraftSaveKey,
  composeDraftIsDirty,
  composeDraftIsEmpty,
  composeReplyIsUnwritten,
  composeDraftLifecycle,
  composeDraftTransition,
  planComposeClose,
  shouldCaptureProgrammaticComposeChange,
  type ComposeDraftLifecycle,
  type ComposeDraftLifecycleEvent,
  type ComposeDraftSnapshot,
} from "~/lib/compose-draft-lifecycle";
import { buildInitialComposeFields } from "~/lib/compose-initialization";

interface DraftIdentity {
  id: string;
  version: number;
}

interface ConfirmedDraft {
  identity: DraftIdentity | null;
  attachmentRefs: AttachmentRef[];
}

interface ComposeFormSnapshot extends Omit<ComposeDraftSnapshot, "attachments"> {
  attachments: ComposeAttachmentRecord[];
}

interface ComposeClosePrompt {
  reason: "unsaved" | "save-failed" | "discard" | "access-revoked";
  message?: string;
}

type PendingMissingAttachment = {
  fingerprint: string;
  scheduledFor?: string;
};

/** Every change reaches the server draft this soon; edits made while a save runs follow as soon as it returns. */
const AUTOSAVE_MS = 150;

export function useComposeForm(routeMailboxId?: string, _folder?: string, { bulk = false }: { bulk?: boolean } = {}) {
  // The mailbox the composer opened in. Closing the conversation behind a reply changes the route, never this.
  const [openedIn] = useState(routeMailboxId);
  const mailboxId = openedIn ?? routeMailboxId;
  const toastManager = useKumoToastManager();
  const queryClient = useQueryClient();
  const { composeOptions, closeCompose, trackSend } = useUIStore();
  const recoveryAtMountRef = useRef(peekComposeRecovery());
  // The mailbox this message is written in and sent from. It starts where the
  // composer opened and moves only when the writer picks another From.
  // In a teammate's personal mailbox the message goes out as you unless you pick their address.
  const [composeMailboxState, setComposeMailboxState] = useState(() => {
    const own = queryClient.getQueryData<{ mailbox?: string }>(queryKeys.currentActor)?.mailbox;
    const opened = queryClient.getQueryData<Mailbox[]>(queryKeys.mailboxes.all)?.find((box) => box.id === mailboxId);
    const sendsAsSelf = !composeOptions.draftEmail?.id && opened?.type === "PERSONAL" && own && own !== mailboxId;
    return recoveryAtMountRef.current?.mailboxId ?? composeOptions.draftMailboxId ?? (sendsAsSelf ? own : mailboxId);
  });
  const composeMailboxId = composeMailboxState ?? mailboxId;
  const leftOriginMailbox = Boolean(
    composeMailboxId && mailboxId && composeMailboxId !== mailboxId,
  );
  const { data: currentMailbox } = useMailbox(composeMailboxId);
  const { data: signatureSettings } = useMailboxSignatureSettings(composeMailboxId);
  const signatureSnapshotRef = useRef<MailboxSignature | undefined>(
    signatureSettings?.signature
      ? { ...signatureSettings.signature }
      : undefined,
  );
  const signatureResolutionHandledRef = useRef(
    signatureSnapshotRef.current !== undefined,
  );
  const sendEmailMutation = useSendEmail();
  const saveDraftMutation = useSaveDraft();
  const discardDraftMutation = useDiscardDraft();
  const replyMutation = useReplyToEmail();
  const forwardMutation = useForwardEmail();
  const {
    attachments,
    addFiles,
		addInlineImages,
		inlineImagePreviews,
		removeAttachment: removeAttachmentRecord,
    retryAttachment,
    hydrateFromDraft,
    reconcileSavedDraft,
    reset: resetAttachments,
    restore: restoreAttachments,
    isUploading,
  } = useAttachments(composeMailboxId);

  const [to, setTo] = useState("");
  const [cc, setCc] = useState("");
  const [bcc, setBcc] = useState("");
  const [subject, setSubject] = useState("");
  const [body, setBodyState] = useState("");
  const [canInsertSignature, setCanInsertSignature] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isSending, setIsSending] = useState(false);
  const [draftIdentity, setDraftIdentity] = useState<DraftIdentity | null>(null);
  const [lifecycle, setLifecycle] = useState<ComposeDraftLifecycle>(() =>
		recoveryAtMountRef.current
			? restoredComposeLifecycle(recoveryAtMountRef.current.lifecycle)
			: composeDraftLifecycle(),
	);
  const [closePrompt, setClosePrompt] =
    useState<ComposeClosePrompt | null>(null);
  const [pendingMissingAttachment, setPendingMissingAttachment] =
    useState<PendingMissingAttachment | null>(null);
  const [isResolvingClose, setIsResolvingClose] = useState(false);
  const lifecycleRef = useRef(lifecycle);
  const draftIdentityRef = useRef<DraftIdentity | null>(null);
  const savePromiseRef = useRef<Promise<ConfirmedDraft> | null>(null);
  const lastConfirmedDraftRef = useRef<ConfirmedDraft>({
    identity: null,
    attachmentRefs: [],
  });
  const nextSaveTokenRef = useRef(0);
  const draftCreateKeyRef = useRef<string>(crypto.randomUUID());
  const observedFingerprintRef = useRef<string | null>(null);
  const initializationFingerprintRef = useRef<string | null>(null);
  const initializationSequenceRef = useRef(0);
  const bodyUserDirtyRef = useRef(Boolean(recoveryAtMountRef.current));
  // What a fresh reply opened with; null for a draft or a recovery, which hold the writer's own words.
  const openedBodyRef = useRef<string | null>(null);
  const recoveryAutosaveNeededRef = useRef(Boolean(recoveryAtMountRef.current));
  const sendIdentityRef = useRef(new LogicalSendIdentity());
  const closeCompletionRef = useRef<(() => void) | null>(null);
  const lastInitializedOptionsRef = useRef<typeof composeOptions | null>(null);
  const isDraftEdit = !!composeOptions.draftEmail;
  const hasUnpersistedInitialDraft = Boolean(
    composeOptions.draftEmail && !composeOptions.draftEmail.id,
  );
  const attachmentPolicy = useMemo(
    () => evaluateComposeAttachments(attachments, body),
    [attachments, body],
  );
  const snapshot = useMemo<ComposeFormSnapshot>(
    () => ({ to, cc, bcc, subject, body, attachments }),
    [attachments, bcc, body, cc, subject, to],
  );
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;
	const renderFingerprint = composeDraftFingerprint(snapshot);
	// Mirrors every committed render into the in-memory recovery snapshot, so a
	// remount (lazy boundary, surface change, navigation) restores exactly what
	// was on screen. Intentionally unkeyed: it must track every commit.
	useEffect(() => {
		if (
			lastInitializedOptionsRef.current !== composeOptions ||
			!composeMailboxId
		) {
			return;
		}
		const baseline =
			observedFingerprintRef.current ?? initializationFingerprintRef.current;
		writeComposeRecovery({
			mailboxId: composeMailboxId,
			to,
			cc,
			bcc,
			subject,
			body,
			identity: draftIdentity,
			createKey: draftCreateKeyRef.current,
			attachments,
			lifecycle: composeRecoveryLifecycleForRender(
				lifecycleRef.current,
				baseline !== null && baseline !== renderFingerprint,
			),
		});
	});

  const applyLifecycleEvent = useCallback(
    (event: ComposeDraftLifecycleEvent) => {
      const next = composeDraftTransition(lifecycleRef.current, event);
      lifecycleRef.current = next;
      setLifecycle(next);
      return next;
    },
    [],
  );

  const signatureContext = composeOptions.originalEmail ? `${composeOptions.originalEmail.subject} ${composeOptions.originalEmail.snippet ?? ""}` : "";
  const handleBodyChange = useCallback((nextBody: string) => {
    bodyUserDirtyRef.current = true;
    setBodyState(nextBody);
  }, []);

  const setBodyProgrammatically = useCallback(
    (nextBody: string) => {
      const currentSnapshot = snapshotRef.current;
      if (currentSnapshot.body === nextBody) return;
      const currentFingerprint = composeDraftFingerprint(currentSnapshot);
      const nextSnapshot = { ...currentSnapshot, body: nextBody };
      const nextFingerprint = composeDraftFingerprint(nextSnapshot);
      const initializationFingerprint = initializationFingerprintRef.current;
      let hasUnobservedUserChange = false;
      if (initializationFingerprint !== null) {
        hasUnobservedUserChange =
          initializationFingerprint !== currentFingerprint;
        initializationFingerprintRef.current = nextFingerprint;
      } else {
        const observedFingerprint = observedFingerprintRef.current;
        hasUnobservedUserChange =
          observedFingerprint !== null &&
          observedFingerprint !== currentFingerprint;
        observedFingerprintRef.current = nextFingerprint;
      }
      if (shouldCaptureProgrammaticComposeChange({
        hasDraftIdentity: Boolean(draftIdentityRef.current),
        phase: lifecycleRef.current.phase,
        hasUnobservedUserChange,
      })) {
        applyLifecycleEvent({ type: "edited" });
      }
      snapshotRef.current = nextSnapshot;
      setBodyState(nextBody);
    },
    [applyLifecycleEvent],
  );

  const formTitle = useMemo(() => {
    // A reply picked up again is still the reply; only a new message reads as a draft.
    if (isDraftEdit && composeOptions.mode === "new") return "Edit Draft";
    switch (composeOptions.mode) {
      case "reply":
        return "Reply";
      case "reply-all":
        return "Reply All";
      case "forward":
        return "Forward";
      default:
        return "New Message";
    }
  }, [composeOptions.mode, isDraftEdit]);

  useEffect(() => {
    if (lastInitializedOptionsRef.current === composeOptions) return;
    lastInitializedOptionsRef.current = composeOptions;

		const recovery = recoveryAtMountRef.current?.mailboxId === composeMailboxId
			? recoveryAtMountRef.current
			: readComposeRecovery(composeMailboxId);
		const initialFields = recovery
			? {
					to: recovery.to,
					cc: recovery.cc,
					bcc: recovery.bcc,
					subject: recovery.subject,
					body: recovery.body,
				}
			: buildInitialComposeFields({
					composeOptions,
					mailboxEmail: composeMailboxId,
					threadMailboxEmail: mailboxId,
					signature: signatureSnapshotRef.current,
				});
	    const initialIdentity = recovery?.identity ?? (composeOptions.draftEmail?.id
	      ? {
	          id: composeOptions.draftEmail.id,
	          version: composeOptions.draftEmail.draft_version ?? 1,
	        }
	      : null);
    setError(null);
    setTo(initialFields.to);
    setCc(initialFields.cc);
    setBcc(initialFields.bcc);
    setSubject(initialFields.subject);
    setBodyState(initialFields.body);
    openedBodyRef.current = recovery || composeOptions.draftEmail ? null : initialFields.body;
    bodyUserDirtyRef.current = Boolean(recovery || composeOptions.draftEmail);
    setCanInsertSignature(false);
    setPendingMissingAttachment(null);
    setDraftIdentity(initialIdentity);
    draftIdentityRef.current = initialIdentity;
    const initialAttachmentPolicy = initialIdentity
      ? evaluateStoredDraftAttachments(
          initialIdentity.id,
          composeOptions.draftEmail?.attachments,
					composeOptions.draftEmail?.body ?? "",
        )
      : null;
    lastConfirmedDraftRef.current = {
      identity: initialIdentity,
      attachmentRefs:
        initialAttachmentPolicy?.ok ? initialAttachmentPolicy.refs : [],
    };
    // A forward carries the original's files the way every mail client does;
    // each one is a removable chip that references the stored copy.
    const forwardedOriginal =
      !recovery &&
      !composeOptions.draftEmail &&
      composeOptions.mode === "forward"
        ? composeOptions.originalEmail
        : null;
    const seededAttachments = forwardedOriginal
      ? getNonInlineAttachments(forwardedOriginal.attachments)
      : composeOptions.draftEmail?.attachments ?? [];
    initializationFingerprintRef.current = composeDraftFingerprint({
      to: initialFields.to,
      cc: initialFields.cc,
      bcc: initialFields.bcc,
      subject: initialFields.subject,
      body: initialFields.body,
      attachments: seededAttachments.map(
        (attachment) => ({
          filename: attachment.filename,
          mimetype: attachment.mimetype,
          size: attachment.size,
          status: "ready",
          disposition:
            attachment.disposition === "inline" ? "inline" : "attachment",
          contentId: attachment.content_id,
        }),
      ),
    });
    observedFingerprintRef.current = null;
    const initializationSequence = ++initializationSequenceRef.current;
    window.setTimeout(() => {
      if (initializationSequenceRef.current !== initializationSequence) return;
      observedFingerprintRef.current = composeDraftFingerprint(
        snapshotRef.current,
      );
      initializationFingerprintRef.current = null;
    }, 0);
		const initialLifecycle = recovery
			? restoredComposeLifecycle(recovery.lifecycle)
			: composeDraftLifecycle();
		lifecycleRef.current = initialLifecycle;
		setLifecycle(initialLifecycle);
		recoveryAutosaveNeededRef.current = Boolean(
			recovery && composeDraftIsDirty(initialLifecycle),
		);
    sendIdentityRef.current.reset();
    draftCreateKeyRef.current = recovery?.createKey ?? crypto.randomUUID();

		if (recovery) {
			restoreAttachments(recovery.attachments);
		} else if (composeOptions.draftEmail?.id) {
			hydrateFromDraft(
				composeOptions.draftEmail.id,
				composeOptions.draftEmail.attachments,
			);
		} else if ((composeOptions.correctsEmailId || forwardedOriginal) && seededAttachments.length > 0) {
			hydrateFromDraft(composeOptions.correctsEmailId ?? forwardedOriginal!.id, seededAttachments);
		} else {
			resetAttachments();
		}
  }, [
    applyLifecycleEvent,
    composeOptions,
    currentMailbox?.email,
    hydrateFromDraft,
	    resetAttachments,
		restoreAttachments,
  ]);

  const fingerprint = renderFingerprint;
  useEffect(() => {
    if (initializationFingerprintRef.current !== null) {
      if (initializationFingerprintRef.current === fingerprint) {
        observedFingerprintRef.current = fingerprint;
        initializationFingerprintRef.current = null;
      }
      return;
    }
    if (observedFingerprintRef.current === null) {
      observedFingerprintRef.current = fingerprint;
      return;
    }
    if (observedFingerprintRef.current !== fingerprint) {
      observedFingerprintRef.current = fingerprint;
      applyLifecycleEvent({ type: "edited" });
    }
  }, [applyLifecycleEvent, fingerprint]);

  useEffect(() => {
    if (
      signatureResolutionHandledRef.current ||
      !signatureSettings?.signature ||
      initializationFingerprintRef.current !== null ||
      lastInitializedOptionsRef.current !== composeOptions
    ) {
      return;
    }
    const signature = { ...signatureSettings.signature };
    signatureSnapshotRef.current = signature;
    signatureResolutionHandledRef.current = true;
    const signatureMode = composeOptions.draftEmail
      ? "draft"
      : composeOptions.mode;
    const plan = planDelayedComposeSignature({
      bodyHtml: snapshotRef.current.body,
      signatureText: signature.text,
      logo: signature.logo,
      enabled: signature.enabled,
      mode: signatureMode,
      pristine: !bodyUserDirtyRef.current,
    });
    if (plan.action === "insert") {
      setBodyProgrammatically(localizeComposeSignature(plan.bodyHtml, signatureContext));
      setCanInsertSignature(false);
    } else {
      setCanInsertSignature(plan.action === "offer-manual");
    }
  }, [composeOptions, fingerprint, setBodyProgrammatically, signatureContext, signatureSettings?.signature]);

  const insertSignature = useCallback(() => {
    const signature = signatureSnapshotRef.current;
    if (!signature?.enabled) return;
    const signatureMode = composeOptions.draftEmail
      ? "draft"
      : composeOptions.mode;
    const result = insertComposeSignatureManually(
      snapshotRef.current.body,
      signature.text,
      signatureMode,
      signature.logo,
    );
    setCanInsertSignature(false);
    if (!result.inserted) return;
    bodyUserDirtyRef.current = true;
    setBodyState(localizeComposeSignature(result.bodyHtml, signatureContext));
  }, [composeOptions.draftEmail, composeOptions.mode, signatureContext]);

  /** An AI draft replaces the body above the signature. */
  const applyAiBody = useCallback((nextAiBody: string) => {
    bodyUserDirtyRef.current = true;
    const signature = signatureSnapshotRef.current;
    const body = replaceWithAiDraft(snapshotRef.current.body, nextAiBody);
    const next = localizeComposeSignature(signature?.enabled
      ? insertComposeSignature(body, signature.text, "new", signature.logo).bodyHtml
      : body);
    setBodyState(next);
    if (signature?.enabled) setCanInsertSignature(false);
    return next;
  }, []);

  // Choosing another From moves the message to that mailbox: the draft there
  // starts fresh, the one already saved here goes, and the signature follows.
  const signatureFollowsFromRef = useRef(false);
  const changeFrom = useCallback((nextMailboxId: string) => {
    if (!composeMailboxId || nextMailboxId === composeMailboxId) return;
    const left = draftIdentityRef.current;
    if (left) {
      discardDraftMutation.mutate({ mailboxId: composeMailboxId, id: left.id, version: left.version });
    }
    draftIdentityRef.current = null;
    setDraftIdentity(null);
    lastConfirmedDraftRef.current = { identity: null, attachmentRefs: [] };
    draftCreateKeyRef.current = crypto.randomUUID();
    signatureSnapshotRef.current = undefined;
    signatureFollowsFromRef.current = true;
    setCanInsertSignature(false);
    setBodyState(removeComposeSignatures(snapshotRef.current.body));
    setComposeMailboxState(nextMailboxId);
  }, [composeMailboxId, discardDraftMutation]);
  useEffect(() => {
    const signature = signatureSettings?.signature;
    if (!signatureFollowsFromRef.current || !signature) return;
    signatureFollowsFromRef.current = false;
    signatureSnapshotRef.current = { ...signature };
    if (!signature.enabled) return;
    setBodyState(localizeComposeSignature(insertComposeSignature(snapshotRef.current.body, signature.text, composeOptions.mode, signature.logo).bodyHtml, signatureContext));
  }, [composeOptions.mode, signatureSettings?.signature]);

	const removeAttachment = useCallback((localId: string) => {
		const attachment = snapshotRef.current.attachments.find(
			(candidate) => candidate.localId === localId,
		);
		if (attachment?.disposition === "inline" && attachment.contentId) {
			const nextBody = removeManagedInlineImageNodes(
				snapshotRef.current.body,
				attachment.contentId,
			);
			if (nextBody !== snapshotRef.current.body) handleBodyChange(nextBody);
		}
		removeAttachmentRecord(localId);
	}, [handleBodyChange, removeAttachmentRecord]);

  const observeLatestRevision = useCallback(() => {
    const latestFingerprint = composeDraftFingerprint(snapshotRef.current);
    if (observedFingerprintRef.current !== latestFingerprint) {
      observedFingerprintRef.current = latestFingerprint;
      return applyLifecycleEvent({ type: "edited" }).localRevision;
    }
    return lifecycleRef.current.localRevision;
  }, [applyLifecycleEvent]);

  const saveCurrentDraft = useCallback(
    async function saveLatest(force = false): Promise<ConfirmedDraft> {
      const activeSave = savePromiseRef.current;
      if (activeSave) {
        await activeSave;
        if (savePromiseRef.current === activeSave) {
          savePromiseRef.current = null;
        }
        observeLatestRevision();
        if (composeDraftIsDirty(lifecycleRef.current)) {
          return saveLatest(false);
        }
        return lastConfirmedDraftRef.current;
      }

      const revision = observeLatestRevision();
      if (!force && !composeDraftIsDirty(lifecycleRef.current)) {
        const currentPolicy = evaluateComposeAttachments(
          snapshotRef.current.attachments,
					snapshotRef.current.body,
        );
        if (!currentPolicy.ok) throw new Error(currentPolicy.error);
        return {
          identity: draftIdentityRef.current,
          attachmentRefs: currentPolicy.refs,
        };
      }
      if (!composeMailboxId) throw new Error("No mailbox is available for this draft.");

      const savedSnapshot = snapshotRef.current;
      const savedAttachmentSnapshot = [...savedSnapshot.attachments];
      const savedAttachmentPolicy = evaluateComposeAttachments(
        savedAttachmentSnapshot,
				savedSnapshot.body,
      );
      const token = ++nextSaveTokenRef.current;
      applyLifecycleEvent({ type: "save-started", token, revision });

      const savePromise = (async () => {
        if (!savedAttachmentPolicy.ok) throw new Error(savedAttachmentPolicy.error);
        const identity = draftIdentityRef.current;
        const draftSaveKey = await composeDraftSaveKey({
          composeKey: draftCreateKeyRef.current,
          draftId: identity?.id,
          draftVersion: identity?.version,
          fingerprint: JSON.stringify([
            composeDraftFingerprint(savedSnapshot),
            savedAttachmentPolicy.refs,
          ]),
        });
        // A forward starts its own conversation. Linking its draft to the
        // forwarded message would reopen and send it as a reply in that thread.
        // A reply written from another mailbox lives there, where the message it answers does not.
        const answers = composeOptions.mode !== "forward" && !leftOriginMailbox;
        const draftRequest = {
          mailboxId: composeMailboxId,
          draft: {
            to: savedSnapshot.to,
            cc: savedSnapshot.cc || undefined,
            bcc: savedSnapshot.bcc || undefined,
            subject: savedSnapshot.subject,
            body: savedSnapshot.body,
            in_reply_to: answers
              ? composeOptions.originalEmail?.id ||
                composeOptions.draftEmail?.in_reply_to ||
                undefined
              : undefined,
            thread_id: answers
              ? composeOptions.originalEmail?.thread_id ||
                composeOptions.draftEmail?.thread_id ||
                composeOptions.originalEmail?.id ||
                undefined
              : undefined,
            draft_id: identity?.id,
            draft_version: identity?.version,
            draft_create_key: identity ? undefined : draftCreateKeyRef.current,
            draft_save_key: draftSaveKey,
            attachments: savedAttachmentPolicy.refs,
          },
        };
        let saved;
        try {
          saved = await saveDraftMutation.mutateAsync(draftRequest);
        } catch (firstError) {
          const saveStillInProgress =
            firstError instanceof ApiError &&
            firstError.body.code === "draft_save_in_progress";
          const retryableSave =
            !(firstError instanceof ApiError) ||
            firstError.status >= 500 ||
            saveStillInProgress;
          if (!retryableSave) throw firstError;
          if (saveStillInProgress) {
            await new Promise((resolve) => window.setTimeout(resolve, 500));
          }
          saved = await saveDraftMutation.mutateAsync(draftRequest);
        }
        const nextIdentity = {
          id: saved.id,
          version: saved.draft_version ?? 1,
        };
        const confirmedAttachments = evaluateStoredDraftAttachments(
          saved.id,
          saved.attachments,
          saved.body ?? savedSnapshot.body,
        );
        if (!confirmedAttachments.ok) {
          throw new Error(confirmedAttachments.error);
        }
        draftIdentityRef.current = nextIdentity;
        setDraftIdentity(nextIdentity);
        const reconciledAttachments = await reconcileSavedDraft(
          saved.id,
          savedAttachmentSnapshot,
          saved.attachments,
          saved.attachment_save_scope,
        );
        snapshotRef.current = {
          ...snapshotRef.current,
          attachments: reconciledAttachments,
        };
        const confirmed = {
          identity: nextIdentity,
          attachmentRefs: confirmedAttachments.refs,
        };
        lastConfirmedDraftRef.current = confirmed;
        sendIdentityRef.current.reset();
        applyLifecycleEvent({
          type: "save-succeeded",
          token,
          revision,
        });
        setError(null);
        return confirmed;
      })();
      savePromiseRef.current = savePromise;

      let confirmed: ConfirmedDraft;
      try {
        confirmed = await savePromise;
      } catch (saveError) {
        const message =
          saveError instanceof Error
            ? saveError.message
            : "Failed to save draft.";
        applyLifecycleEvent({ type: "save-failed", token, error: message });
        setError(message);
        throw saveError instanceof Error ? saveError : new Error(message);
      } finally {
        if (savePromiseRef.current === savePromise) {
          savePromiseRef.current = null;
        }
      }
      observeLatestRevision();
      if (composeDraftIsDirty(lifecycleRef.current)) {
        return saveLatest(false);
      }
      return confirmed;
    },
    [
      applyLifecycleEvent,
      composeMailboxId,
      composeOptions,
      leftOriginMailbox,
      observeLatestRevision,
      reconcileSavedDraft,
      saveDraftMutation,
    ],
  );

  // Keyed on the phase alone: typing keeps the phase "pending", so the timer
  // runs from the first unsaved keystroke and is never pushed back by the next.
  const saveCurrentDraftRef = useRef(saveCurrentDraft);
  saveCurrentDraftRef.current = saveCurrentDraft;
  useEffect(() => {
		const shouldAutosave =
			lifecycle.phase === "pending" ||
			(lifecycle.phase === "failed" && recoveryAutosaveNeededRef.current);
    // A message to many people keeps its files as uploads until it is queued (the bulk API takes uploads, a saved draft
    // turns them into draft attachments), so it is saved only when the writer closes and asks to keep it.
    if (!shouldAutosave || isSending || closePrompt || isUploading || bulk) {
      return;
    }
    const timer = window.setTimeout(() => {
			recoveryAutosaveNeededRef.current = false;
      void saveCurrentDraftRef.current().catch(() => undefined);
    }, AUTOSAVE_MS);
    return () => window.clearTimeout(timer);
  }, [bulk, closePrompt, isSending, isUploading, lifecycle.phase]);

  const hasUnconfirmedWork =
    composeDraftIsDirty(lifecycle) ||
    lifecycle.phase === "saving" ||
    lifecycle.phase === "failed" ||
    (hasUnpersistedInitialDraft && !draftIdentity);
  useEffect(() => {
		if (!hasUnconfirmedWork && !isSending) return;
    const warnBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warnBeforeUnload);
    return () => window.removeEventListener("beforeunload", warnBeforeUnload);
	}, [hasUnconfirmedWork, isSending]);

  const finishClose = useCallback(() => {
    const complete = closeCompletionRef.current;
    closeCompletionRef.current = null;
    closeCompose(!leftOriginMailbox);
    complete?.();
  }, [closeCompose, leftOriginMailbox]);

  const discardAndClose = useCallback(async (quiet = false) => {
    if (isResolvingClose || !composeMailboxId) return;
    setIsResolvingClose(true);
    try {
      const activeSave = savePromiseRef.current;
      if (activeSave) await activeSave.catch(() => undefined);
      const identity = draftIdentityRef.current;
      if (identity) {
        await discardDraftMutation
          .mutateAsync({
            mailboxId: composeMailboxId,
            id: identity.id,
            version: identity.version,
          })
          .catch((error: unknown) => {
            // A draft that is already gone (sent, or discarded in another tab) is what discarding asked for.
            if (!(error instanceof ApiError && error.status === 404)) throw error;
            void queryClient.invalidateQueries({ queryKey: ["emails", composeMailboxId] });
          });
      }
      setClosePrompt(null);
      finishClose();
      if (!quiet) toastManager.add({ title: identity ? "Draft discarded" : "Changes discarded" });
    } catch (discardError) {
      const message =
        discardError instanceof Error
          ? discardError.message
          : "The draft could not be discarded.";
      setError(message);
      setClosePrompt({
        reason:
          discardError instanceof ApiError && discardError.status === 403
            ? "access-revoked"
            : "discard",
        message:
          discardError instanceof ApiError && discardError.status === 403
            ? "Your mailbox access was removed. You can discard only these local changes and close; the server draft will remain unchanged."
            : message,
      });
    } finally {
      setIsResolvingClose(false);
    }
  }, [
    composeMailboxId,
    discardDraftMutation,
    finishClose,
    isResolvingClose,
    queryClient,
    toastManager,
  ]);

  const replyIsUnwritten = useCallback(() => {
    const opened = openedBodyRef.current;
    return !composeOptions.draftEmail && (composeOptions.mode === "reply" || composeOptions.mode === "reply-all") && opened !== null &&
      composeReplyIsUnwritten(snapshotRef.current, opened);
  }, [composeOptions.draftEmail, composeOptions.mode]);

  const requestClose = useCallback(async (onClosed?: () => void, saveBeforeLeaving = false) => {
    if (isSending || isResolvingClose) return;
    closeCompletionRef.current = onClosed ?? null;
    if (replyIsUnwritten()) {
      void discardAndClose(true);
      return;
    }
    const closePlan = planComposeClose({
      isDirty: composeDraftIsDirty(lifecycleRef.current),
      isSaving: lifecycleRef.current.phase === "saving",
      hasPersistedDraft: Boolean(draftIdentityRef.current),
      hasUnpersistedInitialDraft:
        hasUnpersistedInitialDraft && !draftIdentityRef.current,
      isEmpty: composeDraftIsEmpty(snapshotRef.current),
    });
    if (closePlan === "close-now") {
      finishClose();
      return;
    }
    if (closePlan === "ask" && !saveBeforeLeaving) {
      setClosePrompt({ reason: "unsaved" });
      return;
    }

    setIsResolvingClose(true);
    try {
      await saveCurrentDraft(!draftIdentityRef.current);
      finishClose();
    } catch (closeError) {
      setClosePrompt({
        reason:
          closeError instanceof ApiError && closeError.status === 403
            ? "access-revoked"
            : "save-failed",
        message:
          closeError instanceof Error
            ? closeError.message
            : "The draft could not be saved.",
      });
    } finally {
      setIsResolvingClose(false);
    }
  }, [
    discardAndClose,
    replyIsUnwritten,
    finishClose,
    hasUnpersistedInitialDraft,
    isResolvingClose,
    isSending,
    saveCurrentDraft,
  ]);

  const requestDiscard = useCallback(() => {
    if (isSending || isResolvingClose) return;
    if (
      !draftIdentityRef.current &&
      composeDraftIsEmpty(snapshotRef.current) &&
      !composeDraftIsDirty(lifecycleRef.current)
    ) {
      finishClose();
      return;
    }
    // An empty reply has nothing to lose: it goes without asking.
    if (replyIsUnwritten()) {
      void discardAndClose(true);
      return;
    }
    setClosePrompt({ reason: "discard" });
  }, [discardAndClose, finishClose, isResolvingClose, isSending, replyIsUnwritten]);

  const keepEditing = useCallback(() => {
    closeCompletionRef.current = null;
    setClosePrompt(null);
  }, []);

  const saveAndClose = useCallback(async () => {
    if (isResolvingClose) return;
    setIsResolvingClose(true);
    try {
      await saveCurrentDraft(!draftIdentityRef.current);
      setClosePrompt(null);
      finishClose();
	    } catch (closeError) {
	      setClosePrompt({
	        reason:
	          closeError instanceof ApiError && closeError.status === 403
	            ? "access-revoked"
	            : "save-failed",
        message:
          closeError instanceof Error
            ? closeError.message
            : "The draft could not be saved.",
      });
    } finally {
      setIsResolvingClose(false);
    }
  }, [finishClose, isResolvingClose, saveCurrentDraft]);

  const discardLocalAndClose = useCallback(() => {
    setClosePrompt(null);
    finishClose();
    toastManager.add({
      title: "Local changes discarded",
      description: "The server draft was left unchanged.",
    });
  }, [finishClose, toastManager]);

  const handleSaveDraft = useCallback(async () => {
    if (isSending || isResolvingClose) return;
    try {
      await saveCurrentDraft(!draftIdentityRef.current);
      toastManager.add({ title: "Draft saved" });
    } catch (saveError) {
      toastManager.add({
        title:
          saveError instanceof Error ? saveError.message : "Failed to save draft.",
        variant: "error",
      });
    }
  }, [isResolvingClose, isSending, saveCurrentDraft, toastManager]);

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
						threadMailboxId: mailboxId,
						email: { ...emailData, ...(original ? { ...replyHeaders(original), thread_mailbox_id: mailboxId } : {}) },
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
      // Handed to the mailbox-level watcher: this composer unmounts on the very
      // next line, so it can never see the delivery reach its outcome.
      trackSend({
        deliveryId: result.deliveryId,
        emailId: result.id,
        mailboxId: composeMailboxId,
        ...(leftOriginMailbox && mailboxId ? { threadMailboxId: mailboxId } : {}),
        undoUntil: result.undoUntil,
        scheduledFor: result.scheduledFor ?? undefined,
        title: enqueuePlan.title,
        canUndo: enqueuePlan.canUndo,
        mode: composeOptions.mode,
        originalEmailId: composeOptions.originalEmail?.id,
        correctsEmailId: leftOriginMailbox ? undefined : composeOptions.correctsEmailId,
        conversationId: composeOptions.mode === "new" || !composeOptions.originalEmail ? undefined
          : composeOptions.originalEmail.conversation_id ?? composeOptions.originalEmail.thread_id ?? composeOptions.originalEmail.id,
        to: sendingTo(composeOptions.mode !== "forward" ? composeOptions.originalEmail : undefined, to, cc, bcc),
      });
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

  const handleSend = (e: FormEvent, scheduledFor?: string) => {
    e.preventDefault();
    void requestSend(scheduledFor);
  };

  const confirmMissingAttachment = () => {
    const pending = pendingMissingAttachment;
    if (!pending) return;
    setPendingMissingAttachment(null);
    void requestSend(pending.scheduledFor, pending.fingerprint);
  };

  const cancelMissingAttachment = () => setPendingMissingAttachment(null);

  // Saves follow typing within a fraction of a second, so the face says only what holds: saved, or a save that failed.
  const draftStatusLabel =
    lifecycle.phase === "failed"
      ? "Save failed"
      : draftIdentity && lifecycle.localRevision > 0 && lifecycle.phase === "saved"
        ? "Draft saved"
        : "";

  return {
    to,
    setTo,
    cc,
    setCc,
    bcc,
    setBcc,
    subject,
    setSubject,
    body,
    setBody: handleBodyChange,
    handleBodyChange,
    applyAiBody,
    canInsertSignature,
    insertSignature,
    error,
    setError,
    isSavingDraft: lifecycle.phase === "saving",
    isSending,
    formTitle,
    handleSaveDraft,
    handleSend,
    isMissingAttachmentWarningOpen: Boolean(pendingMissingAttachment),
    confirmMissingAttachment,
    cancelMissingAttachment,
    requestClose,
    requestDiscard,
    closePrompt,
    keepEditing,
    saveAndClose,
    discardAndClose,
    discardLocalAndClose,
    isResolvingClose,
    draftStatusLabel,
    hasPersistedDraft: Boolean(draftIdentity),
    hasUnconfirmedWork,
    originMailboxId: composeMailboxId,
    /** Where the conversation being answered lives; From may be another mailbox. */
    threadMailboxId: mailboxId,
    changeFrom,
    attachments,
    addFiles,
		addInlineImages,
		inlineImagePreviews,
    removeAttachment,
    retryAttachment,
    isUploading,
    hasAttachmentIssue: !attachmentPolicy.ok,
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

/** The first name of who a send goes to, as its toast names it: the person answered, else the first address. */
/** Who a send goes to, as the countdown names it: the person answered by name when it goes to them, and how many more. */
function sendingTo(answered: { sender: string; sender_name?: string | null } | null | undefined, ...fields: string[]): string | undefined {
  const recipients = fields.flatMap((field) => parseRecipientText(field));
  if (!recipients.length) return undefined;
  const answeredName = answered?.sender_name?.trim().split(/\s+/)[0];
  const first = answeredName && recipients.some((address) => address.toLowerCase() === answered!.sender.trim().toLowerCase()) ? answeredName : recipients[0]!;
  const others = recipients.length - 1;
  return others > 0 ? `${first} and ${others} ${others === 1 ? "other" : "others"}` : first;
}
