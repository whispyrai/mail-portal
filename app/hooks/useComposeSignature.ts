// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

/**
 * The mailbox signature in the composer: signed by default when the settings arrive after the composer opened, kept
 * under an AI draft, and moved with the message when the writer picks another From.
 */
import { type RefObject, useCallback, useEffect, useRef, useState } from "react";
import { useMailboxSignatureSettings } from "~/queries/mailbox-signature-settings";
import type { ComposeOptions } from "~/hooks/useUIStore";
import {
  insertComposeSignature,
  insertComposeSignatureManually,
  planDelayedComposeSignature,
  localizeComposeSignature,
  removeComposeSignatures,
  replaceWithAiDraft,
} from "~/lib/compose-signature";
import type { MailboxSignature } from "../../shared/mailbox-signature-settings";

export function useComposeSignature({ composeMailboxId, composeOptions, initializedOptionsRef, bodyRef, bodyUserDirtyRef, openedBodyRef, fingerprint, setBody, setBodyProgrammatically }: {
  composeMailboxId: string | undefined;
  composeOptions: ComposeOptions;
  /** The compose options the form last initialized from; the signature waits until the form has. */
  initializedOptionsRef: RefObject<ComposeOptions | null>;
  bodyRef: RefObject<{ body: string }>;
  bodyUserDirtyRef: RefObject<boolean>;
  openedBodyRef: RefObject<string | null>;
  fingerprint: string;
  setBody(body: string): void;
  setBodyProgrammatically(body: string): void;
}) {
  const { data: signatureSettings } = useMailboxSignatureSettings(composeMailboxId);
  const signatureSnapshotRef = useRef<MailboxSignature | undefined>(
    signatureSettings?.signature ? { ...signatureSettings.signature } : undefined,
  );
  const signatureResolutionHandledRef = useRef(signatureSnapshotRef.current !== undefined);
  const [canInsertSignature, setCanInsertSignature] = useState(false);
  /** A form opening afresh offers no manual signature until the settings say so. */
  const withdrawOffer = useCallback(() => setCanInsertSignature(false), []);
  const signatureContext = composeOptions.originalEmail ? `${composeOptions.originalEmail.subject} ${composeOptions.originalEmail.snippet ?? ""}` : "";
  const signatureMode = composeOptions.draftEmail ? "draft" : composeOptions.mode;

  useEffect(() => {
    if (
      signatureResolutionHandledRef.current ||
      !signatureSettings?.signature ||
      initializedOptionsRef.current !== composeOptions
    ) {
      return;
    }
    const signature = { ...signatureSettings.signature };
    signatureSnapshotRef.current = signature;
    signatureResolutionHandledRef.current = true;
    const plan = planDelayedComposeSignature({
      bodyHtml: bodyRef.current.body,
      signatureText: signature.text,
      logo: signature.logo,
      enabled: signature.enabled,
      mode: signatureMode,
      pristine: !bodyUserDirtyRef.current || signatureMode === "reply" || signatureMode === "reply-all",
    });
    if (plan.action === "insert") {
      const signedBody = localizeComposeSignature(plan.bodyHtml, signatureContext);
      if (openedBodyRef.current === bodyRef.current.body) openedBodyRef.current = signedBody;
      setBodyProgrammatically(signedBody);
      setCanInsertSignature(false);
    } else {
      setCanInsertSignature(plan.action === "offer-manual");
    }
  }, [bodyRef, bodyUserDirtyRef, composeOptions, fingerprint, initializedOptionsRef, openedBodyRef, setBodyProgrammatically, signatureContext, signatureMode, signatureSettings?.signature]);

  const insertSignature = useCallback(() => {
    const signature = signatureSnapshotRef.current;
    if (!signature?.enabled) return;
    const result = insertComposeSignatureManually(bodyRef.current.body, signature.text, signatureMode, signature.logo);
    setCanInsertSignature(false);
    if (!result.inserted) return;
    bodyUserDirtyRef.current = true;
    setBody(localizeComposeSignature(result.bodyHtml, signatureContext));
  }, [bodyRef, bodyUserDirtyRef, setBody, signatureContext, signatureMode]);

  /** An AI draft replaces the body above the signature. */
  const applyAiBody = useCallback((nextAiBody: string) => {
    bodyUserDirtyRef.current = true;
    const signature = signatureSnapshotRef.current;
    const body = replaceWithAiDraft(bodyRef.current.body, nextAiBody);
    const next = localizeComposeSignature(signature?.enabled
      ? insertComposeSignature(body, signature.text, "new", signature.logo).bodyHtml
      : body);
    setBody(next);
    if (signature?.enabled) setCanInsertSignature(false);
    return next;
  }, [bodyRef, bodyUserDirtyRef, setBody]);

  // Choosing another From takes this signature off; the new mailbox's goes on once its settings arrive.
  const followsFromRef = useRef(false);
  const followFrom = useCallback(() => {
    signatureSnapshotRef.current = undefined;
    followsFromRef.current = true;
    setCanInsertSignature(false);
    setBody(removeComposeSignatures(bodyRef.current.body));
  }, [bodyRef, setBody]);
  useEffect(() => {
    const signature = signatureSettings?.signature;
    if (!followsFromRef.current || !signature) return;
    followsFromRef.current = false;
    signatureSnapshotRef.current = { ...signature };
    if (!signature.enabled) return;
    setBody(localizeComposeSignature(insertComposeSignature(bodyRef.current.body, signature.text, composeOptions.mode, signature.logo).bodyHtml, signatureContext));
  }, [composeOptions.mode, signatureSettings?.signature]);

  return {
    /** The signature a new form opens with, when the settings are already known. */
    signatureRef: signatureSnapshotRef,
    canInsertSignature,
    withdrawOffer,
    insertSignature,
    applyAiBody,
    followFrom,
  };
}
