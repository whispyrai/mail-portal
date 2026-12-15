// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

/**
 * The From mailbox's sign-off and signature parts in the composer: on by default (also when the settings arrive after
 * the composer opened), kept under an AI draft (a draft only takes the greeting and body), and replaced by the new
 * mailbox's when the writer picks another From. They change as parts, never by editing the message's words.
 */
import type { Editor } from "@tiptap/react";
import { type RefObject, useCallback, useEffect, useRef } from "react";
import { useMailboxSignatureSettings } from "~/queries/mailbox-signature-settings";
import type { ComposeOptions } from "~/hooks/useUIStore";
import { QUIET_META, setSignature } from "~/lib/compose-document";
import { textDirection } from "../../shared/bidi.ts";
import { htmlToParts, mailboxSignature, partsToHtml, signatureParts } from "../../shared/message-parts.ts";
import type { MailboxSignature } from "../../shared/mailbox-signature-settings.ts";

export function useComposeSignature({ composeMailboxId, composeOptions, initializedOptionsRef, editor, body, setBody, setBodyQuietly }: {
  composeMailboxId: string | undefined;
  composeOptions: ComposeOptions;
  /** The compose options the form last initialized from; the signature waits until the form has. */
  initializedOptionsRef: RefObject<ComposeOptions | null>;
  editor: Editor | null;
  body: string;
  setBody(body: string): void;
  setBodyQuietly(body: string): void;
}) {
  const { data } = useMailboxSignatureSettings(composeMailboxId);
  const setting = data?.signature;
  /** The setting a new form opens with when it is already known; the form's first body carries it. */
  const signatureRef = useRef<MailboxSignature | undefined>(setting);
  if (setting) signatureRef.current = setting;
  const signature = mailboxSignature(setting);
  const original = composeOptions.originalEmail;
  const openingDir = original && composeOptions.mode !== "forward" ? textDirection(`${original.subject}\n${original.snippet ?? ""}`) : null;

  const bodyRef = useRef(body);
  bodyRef.current = body;
  const apply = useCallback((next: MailboxSignature | undefined, quiet: boolean) => {
    const parts = mailboxSignature(next);
    if (editor && !editor.isDestroyed) {
      const tr = setSignature(editor.state, parts?.block ?? null, parts?.closing ?? "", { dir: openingDir });
      editor.view.dispatch(quiet ? tr.setMeta(QUIET_META, true) : tr);
      return;
    }
    const current = htmlToParts(bodyRef.current);
    const html = partsToHtml({ ...current, ...signatureParts(next, openingDir), ...(current.signOff?.edited ? { signOff: current.signOff } : {}) });
    (quiet ? setBodyQuietly : setBody)(html);
  }, [editor, openingDir, setBody, setBodyQuietly]);

  // Settings that arrive after the form opened sign it then: the form opened without them.
  const handledRef = useRef<ComposeOptions | null>(null);
  useEffect(() => {
    if (!data || initializedOptionsRef.current !== composeOptions || handledRef.current === composeOptions) return;
    handledRef.current = composeOptions;
    if (composeOptions.draftEmail || htmlToParts(bodyRef.current).signature || !mailboxSignature(data.signature)) return;
    apply(data.signature, true);
  }, [apply, body, composeOptions, data, initializedOptionsRef]);

  // Choosing another From replaces the signature with the new mailbox's once its settings are known.
  const followsFromRef = useRef(false);
  const followFrom = useCallback(() => {
    followsFromRef.current = true;
  }, []);
  useEffect(() => {
    if (!followsFromRef.current || !data) return;
    followsFromRef.current = false;
    apply(data.signature, false);
  }, [apply, data]);

  const insertSignature = useCallback(() => apply(setting, false), [apply, setting]);

  return {
    signatureRef,
    /** The mailbox signs its mail, and this message does not carry its signature (the writer took it off). */
    canInsertSignature: Boolean(signature) && !htmlToParts(body).signature,
    insertSignature,
    followFrom,
    /** The closing line a code-written sign-off follows into the language of the message. */
    closing: signature?.closing ?? "",
  };
}
