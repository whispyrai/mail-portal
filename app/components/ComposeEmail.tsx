import { extractAiAuthoredContent } from "~/lib/compose-signature";
import { ownerBlankCount, ownerBlankMessage } from "../../shared/owner-blanks.ts";
// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import { Banner, Button, Dialog, Input, Tooltip } from "@cloudflare/kumo";
import { TrashIcon, XIcon } from "@phosphor-icons/react";
import type { Editor } from "@tiptap/react";
import {
  type ClipboardEvent as ReactClipboardEvent,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { useBlocker, useLocation, useParams } from "react-router";
import { useComposeForm } from "~/hooks/useComposeForm";
import { useUIStore } from "~/hooks/useUIStore";
import { planComposeShortcut, type ComposeShortcutOrigin } from "~/lib/compose-shortcuts";
import { COMPOSE_DOCK_ID, composeSurface, INLINE_COMPOSE_HOST_ID, type ComposeSurface } from "~/lib/compose-surface";
import { useIsPhone } from "~/components/ui/Sheet";
import { consumeComposeFileTransfer, transferContainsFiles } from "~/lib/compose-file-transfer";
import {
  mergeRecipients,
  recipientName,
  rememberHeaderNames,
  rememberRecipientName,
  recipientProblem,
  replyRecipientFields,
  serializeRecipients,
} from "~/lib/recipient-input";
import type { AiDraftRequest } from "~/queries/ai";
import { useMailboxes } from "~/queries/mailboxes";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { operationsKey } from "~/queries/operations";
import api from "~/services/api";
import { queryKeys } from "~/queries/keys";
import type { Mailbox } from "~/types";
import { useReportPresence } from "~/queries/presence";
import { normalizedAddress, parseRecipientText } from "../../shared/recipient-addresses";
import RichTextEditor from "./RichTextEditor";
import ComposeAttachments, { AttachButton } from "./ComposeAttachments";
import RecipientCombobox from "./RecipientCombobox";
import ComposeAi from "./compose/ComposeAi";
import { BulkRecipients, BulkReview, useBulkCompose } from "./compose/BulkCompose";
import SendButton from "./compose/SendButton";
import { ReplyingNow, WhoGetsIt } from "./compose/WhoGetsIt";
import { ReplyingTo } from "./compose/ReplyingTo";
import { Select } from "./ui/Select";
import { ToastSlot } from "./ui/ToastSlot";

/**
 * The frame around the compose form: for new mail, the pane beside the list (full screen under the app bar on a phone,
 * a panel at the bottom end on pages with no list), or a card at the end of the conversation it answers. Only the
 * frame differs between them.
 */
function ComposeChrome({
  variant,
  inlineHost,
  dock,
  open,
  title,
  status,
  onRequestClose,
  closeDisabled,
  surfaceRef,
  onKeyDown,
  children,
}: {
  variant: ComposeSurface;
  inlineHost: HTMLElement | null;
  dock: HTMLElement | null;
  open: boolean;
  title: string;
  status: string;
  onRequestClose: () => void;
  closeDisabled: boolean;
  surfaceRef: RefObject<HTMLElement | null>;
  onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => void;
  children: ReactNode;
}) {
  // Notices raised while writing rise from the composer's top edge, over what is behind it, never over the message.
  const notices = <ToastSlot rank={3} ambient={false} />;
  const header = (
    <div className={`flex shrink-0 items-center gap-2 ${variant === "inline" ? "px-4 pt-3 sm:px-6" : "border-b border-kumo-line px-4 py-2.5"}`}>
      <h2 className="truncate text-sm font-semibold text-kumo-default">{title}</h2>
      <span
        role="status"
        aria-live="polite"
        className={`min-w-0 flex-1 truncate text-xs ${status === "Save failed" ? "font-semibold text-kumo-danger" : "text-kumo-subtle"}`}
      >
        {status}
      </span>
      <Tooltip content="Close (Esc)" asChild>
        <Button
          variant="ghost"
          shape="square"
          size="sm"
          icon={<XIcon size={18} />}
          onClick={onRequestClose}
          disabled={closeDisabled}
          aria-label="Close compose"
        />
      </Tooltip>
    </div>
  );

  function closeFromEditor(event: ReactKeyboardEvent<HTMLElement>) {
    if (
      event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing ||
      closeDisabled || !(event.target instanceof HTMLElement) || !event.target.isContentEditable
    ) return;
    event.preventDefault();
    onRequestClose();
  }

  if (variant === "inline" && inlineHost) {
    return createPortal(
      <>
        {notices}
        <section ref={surfaceRef} data-compose-surface aria-label={title} onKeyDownCapture={closeFromEditor} onKeyDown={onKeyDown} className="flex flex-1 flex-col border-t border-kumo-line bg-kumo-base">
          {header}
          {children}
        </section>
      </>,
      inlineHost,
    );
  }

  if (!open) return null;
  const frame = (
    <section
      ref={surfaceRef}
      data-compose-surface
      aria-label={title}
      onKeyDownCapture={closeFromEditor}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !event.defaultPrevented && !event.nativeEvent.isComposing && !closeDisabled) onRequestClose();
        onKeyDown(event);
      }}
      className={dock
        ? "flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-kumo-base"
        : "flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-kumo-base shadow-xl sm:rounded-t-lg sm:border sm:border-b-0 sm:border-kumo-line"}
    >
      {header}
      {children}
    </section>
  );
  // Docked beside the list, the list's own foot carries the notices.
  if (dock) return createPortal(frame, dock);
  return (
    <div className="fixed inset-x-0 top-14 bottom-0 z-30 flex flex-col sm:inset-x-auto sm:top-auto sm:end-4 sm:h-[min(40rem,calc(100dvh-5rem))] sm:w-[min(38rem,calc(100vw-2rem))]">
      {notices}
      {frame}
    </div>
  );
}

export default function ComposeEmail({ mailboxId: defaultMailboxId }: { mailboxId?: string } = {}) {
  const { mailboxId: routeMailboxId, folder } = useParams<{
    mailboxId: string;
    folder: string;
  }>();

  const mailboxId = routeMailboxId ?? defaultMailboxId;
  const {
    isComposing,
    composeOptions,
    selectedEmailId,
    queuedCompose,
    applyQueuedCompose,
    cancelQueuedCompose,
  } = useUIStore();
  // The inline chrome needs a thread to live in. If that host is not on screen
  // (panel still loading, no thread open) the docked panel is the truthful fallback.
  const [inlineHost, setInlineHost] = useState<HTMLElement | null>(null);
  const wantsInline = composeSurface(composeOptions, selectedEmailId) === "inline";
  useEffect(() => {
    setInlineHost(
      wantsInline ? document.getElementById(INLINE_COMPOSE_HOST_ID) : null,
    );
  }, [wantsInline, composeOptions]);
  const isInline = wantsInline && inlineHost !== null;
  const variant: ComposeSurface = isInline ? "inline" : "modal";
  const phone = useIsPhone();
  const route = useLocation().pathname;
  const [dock, setDock] = useState<HTMLElement | null>(null);
  useEffect(() => {
    setDock(isComposing && !isInline && !phone ? document.getElementById(COMPOSE_DOCK_ID) : null);
  }, [isComposing, isInline, phone, route]);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [draftPreview, setDraftPreview] = useState<string | null>(null);
  // Replying starts in the message. Everything else starts at the recipient
  // the writer still has to choose or confirm.
  const focusesBody =
    composeOptions.mode === "reply" || composeOptions.mode === "reply-all";
  // "To many people": the same message, a copy for each person, queued in the background.
  const [bulkMode, setBulkMode] = useState(Boolean(composeOptions.bulk));
  const [reviewingBulk, setReviewingBulk] = useState(false);
  useEffect(() => {
    setBulkMode(Boolean(composeOptions.bulk));
    setReviewingBulk(false);
  }, [composeOptions]);

  const {
    to,
    setTo,
    cc,
    setCc,
    bcc,
    setBcc,
    subject,
    setSubject,
    body,
    handleBodyChange,
    applyAiBody,
    canInsertSignature,
    insertSignature,
    error,
    isSending,
    formTitle,
    handleSaveDraft,
    handleSend,
    isMissingAttachmentWarningOpen,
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
    isSavingDraft,
    draftStatusLabel,
    hasPersistedDraft,
    hasUnconfirmedWork,
    originMailboxId,
    threadMailboxId,
    changeFrom,
    attachments,
    addFiles,
    addInlineImages,
    inlineImagePreviews,
    removeAttachment,
    retryAttachment,
    isUploading,
    hasAttachmentIssue,
  } = useComposeForm(mailboxId, folder, { bulk: bulkMode });
  const bulk = useBulkCompose({ mailboxId: originMailboxId ?? "", subject, body, attachments });
  const queryClient = useQueryClient();
  const canSendToMany = composeOptions.mode === "new" && !isInline;
  const recipientValues = useMemo(() => ({ to, cc, bcc }), [to, cc, bcc]);
  const original = composeOptions.originalEmail ?? null;
  const conversationId = original?.conversation_id ?? original?.thread_id ?? original?.id ?? null;

  // Chips and the "who gets it" line name people the conversation already names.
  useMemo(() => {
    if (!original) return;
    rememberRecipientName(original.sender, original.sender_name);
    rememberHeaderNames(original.recipient);
    rememberHeaderNames(original.cc);
    const addresses = (original.participants ?? "").split(",");
    const names = (original.participant_names ?? "").split(",");
    addresses.forEach((address, index) => rememberRecipientName(address.trim(), names[index]));
  }, [original]);

  // Sending as another mailbox: offered on every composer when the person can send as more than one.
  const { data: mailboxes = [] } = useMailboxes();
  const showsFrom = mailboxes.length > 1;

  // Cc and Bcc open on demand. A field that holds anyone is always shown, so
  // no recipient is ever hidden, and it stays open once it has held someone.
  const [openedCc, setOpenedCc] = useState(false);
  const [openedBcc, setOpenedBcc] = useState(false);
  // A reply's recipients read as one line until the writer asks to change them.
  const [editingRecipients, setEditingRecipients] = useState(false);
  useEffect(() => {
    setOpenedCc(false);
    setOpenedBcc(false);
    setEditingRecipients(false);
  }, [composeOptions]);
  useEffect(() => {
    if (cc.trim()) setOpenedCc(true);
  }, [cc]);
  useEffect(() => {
    if (bcc.trim()) setOpenedBcc(true);
  }, [bcc]);
  // Opening the recipients grows the composer upward; the message being written stays in sight above Send.
  const editorAreaRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (isInline && editingRecipients) editorAreaRef.current?.scrollIntoView({ block: "nearest" });
  }, [editingRecipients, isInline]);
  const showCc = openedCc || Boolean(cc.trim());
  const showBcc = openedBcc || Boolean(bcc.trim());
  const showRecipientFields =
    !isInline ||
    editingRecipients ||
    composeOptions.mode === "forward" ||
    Boolean(composeOptions.highlightRecipient) ||
    !to.trim();
  const revealRecipientField = (field: "cc" | "bcc") => {
    if (field === "cc") setOpenedCc(true);
    else setOpenedBcc(true);
    setEditingRecipients(true);
    window.requestAnimationFrame(() =>
      document.getElementById(`compose-${field}`)?.focus(),
    );
  };
  // Cc and Bcc stay out of the Tab path (To goes straight to Subject, or to the message in a reply);
  // a click opens them, and so do the keys every mail app uses.
  const revealByKey = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.defaultPrevented || !(event.metaKey || event.ctrlKey) || !event.shiftKey || event.altKey) return;
    const field = event.key.toLowerCase() === "c" ? "cc" : event.key.toLowerCase() === "b" ? "bcc" : null;
    if (!field) return;
    event.preventDefault();
    revealRecipientField(field);
  };

  // A plain reply on a conversation with other people offers to bring them
  // all in, so choosing Reply first is never a dead end.
  const replyAllOffer = useMemo(() => {
    if (composeOptions.mode !== "reply" || !original || !originMailboxId) {
      return null;
    }
    const reply = replyRecipientFields({ original, mailboxAddress: originMailboxId, threadMailboxAddress: threadMailboxId, all: false });
    const everyone = replyRecipientFields({ original, mailboxAddress: originMailboxId, threadMailboxAddress: threadMailboxId, all: true });
    const replyAddresses = new Set(parseRecipientText(reply.to).map(normalizedAddress));
    const others = [
      ...parseRecipientText(everyone.to),
      ...parseRecipientText(everyone.cc),
    ].filter((address) => !replyAddresses.has(normalizedAddress(address)));
    const present = new Set(parseRecipientText(`${to}, ${cc}, ${bcc}`).map(normalizedAddress));
    const missing = others.filter((address) => !present.has(normalizedAddress(address)));
    return missing.length > 0 ? { everyone, missing } : null;
  }, [bcc, cc, composeOptions.mode, original, originMailboxId, threadMailboxId, to]);
  const addEveryoneOnThread = () => {
    if (!replyAllOffer) return;
    const nextTo = mergeRecipients(parseRecipientText(to), parseRecipientText(replyAllOffer.everyone.to));
    const nextCc = mergeRecipients(
      nextTo,
      mergeRecipients(parseRecipientText(cc), parseRecipientText(replyAllOffer.everyone.cc)),
    ).slice(nextTo.length);
    setTo(serializeRecipients(nextTo));
    setCc(serializeRecipients(nextCc));
  };
  const title = formTitle;
  const focusBody = () => editor?.commands.focus();
  const scheduledForRef = useRef<string>(undefined);
  const startedInline = useRef(false);
  useEffect(() => {
    if (wantsInline) startedInline.current = true;
    if (!isComposing) startedInline.current = false;
  }, [isComposing, wantsInline]);
  const navigationBlocker = useBlocker(({ currentLocation, nextLocation }) =>
    isComposing && (hasUnconfirmedWork || (startedInline.current &&
      (currentLocation.pathname !== nextLocation.pathname || currentLocation.search !== nextLocation.search))),
  );
  const handledBlockedNavigationRef = useRef(false);
  const handledQueuedComposeRef = useRef(false);
  const composeFormRef = useRef<HTMLFormElement>(null);
  const inlineSurfaceRef = useRef<HTMLElement>(null);
  const fileDragDepthRef = useRef(0);
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);
  const blanksLeft = ownerBlankCount(extractAiAuthoredContent(body));
  const sendBlocked = isSending || isResolvingClose || isUploading || hasAttachmentIssue || blanksLeft > 0 || draftPreview !== null;
  const sendButtonLabel = isSending
    ? "Sending…"
    : isUploading
      ? "Uploading…"
      : hasAttachmentIssue
        ? "Fix attachments"
        : "Send";

  useEffect(() => {
    if (navigationBlocker.state === "unblocked") {
      handledBlockedNavigationRef.current = false;
      return;
    }
    if (navigationBlocker.state === "blocked" && !handledBlockedNavigationRef.current) {
      handledBlockedNavigationRef.current = true;
      void requestClose(() => navigationBlocker.proceed(), startedInline.current);
    }
  }, [navigationBlocker, requestClose]);

  // The inline composer opens below the last message: once its editor is there, the conversation scrolls to its end,
  // so the whole reply sits above the pinned Send row.
  useEffect(() => {
    const surface = inlineSurfaceRef.current;
    if (!isInline || !editor || !surface) return;
    const reveal = () => {
      surface.scrollIntoView({ block: "end" });
      // On a short screen the reply is taller than the pane: where the writing starts wins, the body of a reply and
      // the To field of a forward.
      const area = composeOptions.mode === "forward" ? surface : editorAreaRef.current;
      const pane = surface.parentElement?.parentElement;
      if (area && pane && area.getBoundingClientRect().top < pane.getBoundingClientRect().top) area.scrollIntoView({ block: "start" });
    };
    reveal();
    // The signature's logo lands after the reply opens and grows it; the reply stays in full view for that moment.
    const observer = new ResizeObserver(reveal);
    observer.observe(surface);
    const settle = window.setTimeout(() => observer.disconnect(), 1500);
    return () => {
      observer.disconnect();
      window.clearTimeout(settle);
    };
  }, [isInline, editor]);

  // A compose request made while this composer holds unsaved work waits here
  // until the same close flow that guards navigation resolves it.
  useEffect(() => {
    if (!queuedCompose) {
      handledQueuedComposeRef.current = false;
      return;
    }
    if (handledQueuedComposeRef.current) return;
    handledQueuedComposeRef.current = true;
    void requestClose(applyQueuedCompose);
  }, [applyQueuedCompose, queuedCompose, requestClose]);

  useEffect(() => {
    const handleShortcut = (event: KeyboardEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      let origin: ComposeShortcutOrigin = "outside";
      if (target && composeFormRef.current?.contains(target)) {
        origin = target.closest('[data-compose-shortcut-surface="nested-overlay"], [role="menu"], [role="listbox"]')
          ? "nested-overlay"
          : "primary";
      }
      const action = planComposeShortcut({
        key: event.key,
        metaKey: event.metaKey,
        ctrlKey: event.ctrlKey,
        altKey: event.altKey,
        shiftKey: event.shiftKey,
        repeat: event.repeat,
        isImeComposing: event.isComposing,
        composeActive: isComposing,
        defaultPrevented: event.defaultPrevented,
        origin,
        hasBlockingState: Boolean(closePrompt || isMissingAttachmentWarningOpen || isResolvingClose),
      });
      if (action === "ignore" || action === "ai-generate") return;
      event.preventDefault();
      event.stopPropagation();
      if (action === "submit") composeFormRef.current?.requestSubmit();
      else if (action === "save") void handleSaveDraft();
    };
    // Captured before the editor sees it: the editor's own Mod-Enter would otherwise insert a line break and swallow Send.
    window.addEventListener("keydown", handleShortcut, true);
    return () => window.removeEventListener("keydown", handleShortcut, true);
  }, [closePrompt, handleSaveDraft, isComposing, isMissingAttachmentWarningOpen, isResolvingClose]);

  const handleKeepEditing = () => {
    keepEditing();
    cancelQueuedCompose();
    if (navigationBlocker.state === "blocked") navigationBlocker.reset();
  };

  // A question about this message belongs to the page it was asked on: moving to another page answers "keep editing".
  const { pathname } = useLocation();
  const askedOnRef = useRef(pathname);
  useEffect(() => {
    if (!closePrompt) {
      askedOnRef.current = pathname;
      return;
    }
    if (pathname !== askedOnRef.current && !isResolvingClose) keepEditing();
  }, [closePrompt, isResolvingClose, keepEditing, pathname]);

  // The docked panel takes Escape on its section; the inline card owns its own.
  // Nested overlays (combobox, menus) mark the event handled before it reaches here.
  const handleInlineKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (!isInline || event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing) return;
    if (isSending || isResolvingClose) return;
    event.preventDefault();
    void requestClose();
  };

  const fileTransfersDisabled = isSending || isResolvingClose;

  const acceptTransferredFiles = (files: File[]) => {
    fileDragDepthRef.current = 0;
    setIsDraggingFiles(false);
    if (fileTransfersDisabled) return;
    addFiles(files);
  };

  const handleOuterPaste = (event: ReactClipboardEvent<HTMLFormElement>) => {
    consumeComposeFileTransfer(event, fileTransfersDisabled ? () => {} : acceptTransferredFiles);
  };

  const handleOuterDragEnter = (event: ReactDragEvent<HTMLFormElement>) => {
    if (!transferContainsFiles(event.dataTransfer)) return;
    event.preventDefault();
    if (fileTransfersDisabled) return;
    fileDragDepthRef.current += 1;
    setIsDraggingFiles(true);
  };

  const handleOuterDragOver = (event: ReactDragEvent<HTMLFormElement>) => {
    if (!transferContainsFiles(event.dataTransfer)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = fileTransfersDisabled ? "none" : "copy";
  };

  const handleOuterDragLeave = () => {
    if (fileDragDepthRef.current === 0) return;
    fileDragDepthRef.current -= 1;
    if (fileDragDepthRef.current === 0) setIsDraggingFiles(false);
  };

  const handleOuterDrop = (event: ReactDragEvent<HTMLFormElement>) => {
    fileDragDepthRef.current = 0;
    setIsDraggingFiles(false);
    consumeComposeFileTransfer(event, fileTransfersDisabled ? () => {} : acceptTransferredFiles);
  };

  const aiRequest = useMemo(() => {
    if (composeOptions.mode === "new") {
      return (prompt: string): AiDraftRequest => ({ kind: "new", prompt, recipient: parseRecipientText(to)[0] });
    }
    if ((composeOptions.mode === "reply" || composeOptions.mode === "reply-all") && conversationId) {
      const kind = composeOptions.aiDraft ?? "reply";
      // Drafted as the chosen From, from the conversation where it lives.
      return (): AiDraftRequest => ({ kind, conversationId, threadMailboxId, messageId: original?.id });
    }
    return null;
  }, [composeOptions.aiDraft, composeOptions.mode, conversationId, original?.id, threadMailboxId, to]);

  const recipientField = (field: "to" | "cc" | "bcc", end?: ReactNode) => (
    <RecipientCombobox
      id={`compose-${field}`}
      label={field === "to" ? "To" : field === "cc" ? "Cc" : "Bcc"}
      field={field}
      mailboxId={originMailboxId ?? ""}
      recipients={recipientValues}
      placeholder={field === "to" ? "Add recipients" : field === "cc" ? "Add Cc recipients" : "Add Bcc recipients"}
      value={recipientValues[field]}
      autoFocus={field === "to" && !focusesBody && !composeOptions.highlightRecipient}
      onChange={field === "to" ? setTo : field === "cc" ? setCc : setBcc}
      highlight={composeOptions.highlightRecipient}
      required={field === "to"}
      end={end}
    />
  );

  const attachmentList = (
    <ComposeAttachments
      attachments={attachments}
      bodyHtml={body}
      onRemove={removeAttachment}
      onRetry={retryAttachment}
      disabled={fileTransfersDisabled}
    />
  );

  return (
    <>
      <ComposeChrome
        variant={variant}
        inlineHost={inlineHost}
        dock={dock}
        open={isComposing}
        title={title}
        status={draftStatusLabel}
        onRequestClose={() => void requestClose()}
        closeDisabled={isSending || isResolvingClose}
        surfaceRef={inlineSurfaceRef}
        onKeyDown={handleInlineKeyDown}
      >
        <form
          ref={composeFormRef}
          data-compose-shortcut-surface="primary"
          // The composer says what is missing in its own words and points at the field, never the browser's pop-up.
          noValidate
          onSubmit={(e) => {
            if (blanksLeft > 0) {
              e.preventDefault();
              return;
            }
            if (bulkMode) {
              e.preventDefault();
              if (!sendBlocked && bulk.ready.length > 0 && subject.trim()) setReviewingBulk(true);
              return;
            }
            if (recipientProblem({ to, cc, bcc })) document.getElementById("compose-to")?.focus();
            const scheduledFor = scheduledForRef.current;
            scheduledForRef.current = undefined;
            handleSend(e, scheduledFor);
          }}
          onKeyDown={revealByKey}
          onPaste={handleOuterPaste}
          onDragEnter={handleOuterDragEnter}
          onDragOver={handleOuterDragOver}
          onDragLeave={handleOuterDragLeave}
          onDrop={handleOuterDrop}
          className={`relative flex flex-1 flex-col ${isInline ? "" : "min-h-0"}`}
        >
          {isDraggingFiles && (
            <div
              role="status"
              aria-live="polite"
              className="pointer-events-none absolute inset-3 z-30 flex items-center justify-center rounded-xl border-2 border-kumo-brand/50 bg-kumo-base/90 px-6 text-center text-sm font-semibold text-kumo-brand shadow-sm"
            >
              Drop files to attach
            </div>
          )}
          <div className={`flex flex-1 flex-col gap-3 px-4 py-3 sm:px-6 ${isInline ? "" : "min-h-0 overflow-y-auto"}`}>
            {error && (
              <div role="alert" aria-live="assertive">
                <Banner variant="error" text={error} />
              </div>
            )}

            {isInline && focusesBody && original && (
              <ReplyingTo original={original} own={normalizedAddress(original.sender) === normalizedAddress(originMailboxId ?? "")} subject={subject} shownSubject={inlineHost.dataset.subject ?? ""} />
            )}

            {showsFrom && (
              <FromPicker
                mailboxes={mailboxes}
                value={originMailboxId ?? ""}
                onChange={changeFrom}
                disabled={attachments.length > 0 || isSending}
              />
            )}

            {bulkMode ? (
              <BulkRecipients bulk={bulk} editor={editor} setSubject={setSubject} onOnePerson={() => setBulkMode(false)} disabled={isSending || isResolvingClose} />
            ) : showRecipientFields ? (
              <>
                {recipientField(
                  "to",
                  (!showCc || !showBcc || canSendToMany) && (
                    <>
                      {!showCc && (
                        <Button type="button" variant="ghost" size="xs" tabIndex={-1} aria-keyshortcuts="Control+Shift+C Meta+Shift+C" onClick={() => revealRecipientField("cc")}>
                          Cc
                        </Button>
                      )}
                      {!showBcc && (
                        <Button type="button" variant="ghost" size="xs" tabIndex={-1} aria-keyshortcuts="Control+Shift+B Meta+Shift+B" onClick={() => revealRecipientField("bcc")}>
                          Bcc
                        </Button>
                      )}
                      {canSendToMany && (
                        <Button type="button" variant="ghost" size="xs" tabIndex={-1} onClick={() => setBulkMode(true)}>
                          To many people
                        </Button>
                      )}
                    </>
                  ),
                )}
                {showCc && recipientField("cc")}
                {showBcc && recipientField("bcc")}
              </>
            ) : (
              <div className="flex min-w-0 items-start gap-1">
                <div className="min-w-0 flex-1">
                  <WhoGetsIt to={to} cc={cc} bcc={bcc} mailboxAddress={originMailboxId ?? ""} />
                </div>
                <Button type="button" variant="ghost" size="xs" className="-my-1 shrink-0" onClick={() => setEditingRecipients(true)}>
                  Change
                </Button>
              </div>
            )}

            {replyAllOffer && !bulkMode && (
              <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-kumo-subtle">
                <span className="min-w-0">
                  {replyAllOffer.missing.length === 1
                    ? `${recipientName(replyAllOffer.missing[0]!) ?? replyAllOffer.missing[0]} is also in this conversation.`
                    : `${replyAllOffer.missing.length} more people are in this conversation.`}
                </span>
                <Button type="button" variant="ghost" size="xs" tabIndex={-1} onClick={addEveryoneOnThread}>
                  Reply all
                </Button>
              </div>
            )}

            {(!isInline || composeOptions.mode === "forward") && (
              <Input
                label={composeOptions.mode === "forward" ? "Subject" : undefined}
                aria-label="Subject"
                name="subject"
                type="text"
                placeholder="What’s this about?"
                dir="auto"
                value={subject}
                className="text-base sm:text-sm"
                onChange={(e) => setSubject(e.target.value)}
                onKeyDown={(event) => {
                  // Enter moves on to the message; only Send sends.
                  if (event.key !== "Enter" || event.metaKey || event.ctrlKey || event.nativeEvent.isComposing) return;
                  event.preventDefault();
                  focusBody();
                }}
                required
              />
            )}

            {composeOptions.mode === "forward" && attachmentList}
            <div ref={editorAreaRef} className={isInline ? "min-w-0 scroll-mb-40" : "flex min-h-[200px] flex-1 flex-col"}>
              <div className={draftPreview ? "hidden" : "contents"}>
                <RichTextEditor
                  value={body}
                  autoFocus={focusesBody}
                  compact={isInline}
                  onEditor={setEditor}
                  onChange={handleBodyChange}
                  onFiles={acceptTransferredFiles}
                  onInlineImages={addInlineImages}
                  inlineImagePreviews={inlineImagePreviews}
                  fileTransfersDisabled={fileTransfersDisabled}
                />
              </div>
              {draftPreview && (
                <div dir="auto" aria-label="Draft preview" className={`whitespace-pre-wrap break-words text-base leading-[1.6] sm:text-sm ${isInline ? "px-1 py-1" : "min-h-[180px] p-3"}`}>
                  {draftPreview.replace(/\{\{([^{}]*)\}\}/g, "[$1]")}
                </div>
              )}
            </div>

            {composeOptions.mode !== "forward" && attachmentList}
          </div>

          {/* Send, attach, Draft with AI and Discard stay in sight while writing: the foot rides the bottom of the
              visible conversation, and the line being typed is kept above it. */}
          <div className={`flex shrink-0 flex-col gap-2 border-t border-kumo-line bg-kumo-base px-4 py-2.5 pb-safe sm:px-6 ${isInline ? "sticky bottom-0 z-10" : "relative"}`}>
            {blanksLeft > 0 && <p role="status" className="text-sm text-kumo-default">{ownerBlankMessage(blanksLeft)}</p>}
            {isInline && showRecipientFields && <WhoGetsIt to={to} cc={cc} bcc={bcc} mailboxAddress={originMailboxId ?? ""} />}
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              {bulkMode ? (
                <Button
                  type="submit"
                  variant="primary"
                  disabled={sendBlocked || bulk.ready.length === 0 || !subject.trim() || Boolean(bulk.writing)}
                  className="basis-full sm:basis-auto"
                >
                  {bulk.writing ? "Writing first lines…" : isUploading ? "Uploading…" : "Review and send"}
                </Button>
              ) : <SendButton
                label={sendButtonLabel}
                loading={isSending}
                disabled={sendBlocked}
                onSendLater={(at) => {
                  scheduledForRef.current = at.toISOString();
                  composeFormRef.current?.requestSubmit();
                }}
                className="basis-full sm:basis-auto"
              />}
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
                <AttachButton onAddFiles={addFiles} disabled={fileTransfersDisabled} />
                {originMailboxId && (
                  <ComposeAi
                    key={`${originMailboxId}:${original?.id ?? "new"}:${composeOptions.mode}`}
                    mailboxId={originMailboxId}
                    request={aiRequest}
                    editor={editor}
                    body={body}
                    setBody={handleBodyChange}
                    applyDraft={applyAiBody}
                    subject={subject}
                    setSubject={isInline ? undefined : setSubject}
                    autoStart={composeOptions.aiDraft === "follow-up"}
                    resumeSaved={Boolean(composeOptions.draftEmail)}
                    setDraftPreview={setDraftPreview}
                  />
                )}
                {canInsertSignature && (
                  <Button type="button" variant="ghost" size="sm" onClick={insertSignature}>
                    Add signature
                  </Button>
                )}
                <div className="ms-auto flex items-center gap-2">
                  {originMailboxId && <ReplyingNow mailboxId={originMailboxId} conversationId={conversationId} />}
                  <Tooltip content="Discard" asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      shape="square"
                      size="sm"
                      icon={<TrashIcon size={16} />}
                      aria-label="Discard"
                      onClick={requestDiscard}
                      disabled={isSending || isResolvingClose}
                    />
                  </Tooltip>
                </div>
              </div>
            </div>
          </div>
        </form>
      </ComposeChrome>
      {isInline && originMailboxId && <ReportReplying mailboxId={originMailboxId} conversationId={conversationId} />}
      {bulkMode && (
        <BulkReview
          bulk={bulk}
          open={reviewingBulk}
          onOpenChange={setReviewingBulk}
          fromLabel={originMailboxId ?? ""}
          onQueued={() => {
            // The campaign's operation row is written with its job; reading it now brings its toast and count.
            void queryClient.invalidateQueries({ queryKey: operationsKey });
            setReviewingBulk(false);
            void discardAndClose(true);
          }}
        />
      )}

      <Dialog.Root
        open={isMissingAttachmentWarningOpen}
        onOpenChange={(open) => {
          if (!open && !isSending) cancelMissingAttachment();
        }}
      >
        <Dialog size="sm" className="grid gap-3 p-4">
          <Dialog.Title className="text-base font-semibold text-kumo-default">Send Without the File?</Dialog.Title>
          <Dialog.Description className="text-sm text-kumo-subtle">
            Your message mentions an attachment. Attach it, or send as it is.
          </Dialog.Description>
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="secondary" disabled={isSending} onClick={cancelMissingAttachment}>
              Back
            </Button>
            <Button type="button" variant="primary" loading={isSending} disabled={isSending} onClick={confirmMissingAttachment}>
              Send anyway
            </Button>
          </div>
        </Dialog>
      </Dialog.Root>

      <Dialog.Root
        open={Boolean(closePrompt)}
        onOpenChange={(open) => {
          if (!open && !isResolvingClose) handleKeepEditing();
        }}
      >
        <Dialog size="sm" className="grid gap-3 p-4">
          <Dialog.Title className="text-base font-semibold text-kumo-default">
            {closePrompt?.reason === "save-failed"
              ? "Save the Draft First"
              : closePrompt?.reason === "access-revoked"
                ? "Mailbox Access Changed"
                : closePrompt?.reason === "discard"
                  ? hasPersistedDraft
                    ? "Discard This Draft?"
                    : "Discard These Changes?"
                  : "Save Before Closing?"}
          </Dialog.Title>
          <Dialog.Description className="text-sm text-kumo-subtle">
            {closePrompt?.message ||
              (closePrompt?.reason === "discard"
                ? hasPersistedDraft
                  ? "The saved draft and its files are removed for good."
                  : "What you wrote here is removed for good."
                : "Save the latest changes, keep editing, or discard the draft.")}
          </Dialog.Description>
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="ghost" disabled={isResolvingClose} onClick={handleKeepEditing}>
              Keep editing
            </Button>
            {closePrompt?.reason !== "access-revoked" && (
              <Button
                type="button"
                variant="secondary"
                loading={isResolvingClose && isSavingDraft}
                disabled={isResolvingClose}
                onClick={() => void saveAndClose()}
              >
                Save and close
              </Button>
            )}
            <Button
              type="button"
              variant="destructive"
              loading={isResolvingClose && !isSavingDraft}
              disabled={isResolvingClose}
              onClick={() =>
                closePrompt?.reason === "access-revoked" ? discardLocalAndClose() : void discardAndClose()
              }
            >
              {closePrompt?.reason === "access-revoked"
                ? "Discard and close"
                : hasPersistedDraft
                  ? "Discard draft"
                  : "Discard changes"}
            </Button>
          </div>
        </Dialog>
      </Dialog.Root>
    </>
  );
}

/** Tells teammates on a shared mailbox that this person is replying here, for as long as the reply is open. */
function ReportReplying({ mailboxId, conversationId }: { mailboxId: string; conversationId: string | null }) {
  useReportPresence(mailboxId, conversationId, "replying");
  return null;
}

/**
 * From, for a person who can send as more than one mailbox: each mailbox by its sending name with its address once
 * under it. The names live in each mailbox's settings, read from the same cache the rest of the app uses.
 */
function FromPicker({ mailboxes, value, onChange, disabled }: {
  mailboxes: Mailbox[];
  value: string;
  onChange(next: string): void;
  disabled: boolean;
}) {
  const details = useQueries({
    queries: mailboxes.map((mailbox) => ({
      queryKey: queryKeys.mailboxes.detail(mailbox.id),
      queryFn: () => api.getMailbox(mailbox.id) as Promise<Mailbox>,
      staleTime: 5 * 60_000,
    })),
  });
  const options = mailboxes.map((mailbox, index) => {
    const named = details[index]?.data?.settings?.fromName?.trim() || mailbox.name?.trim();
    const name = named && named.toLowerCase() !== mailbox.email.toLowerCase() ? named : null;
    return name ? { value: mailbox.id, label: name, detail: mailbox.email } : { value: mailbox.id, label: mailbox.email };
  });
  const chosen = options.find((option) => option.value === value);
  return (
    <div className="flex min-w-0 items-center gap-2">
      <span className="w-10 shrink-0 text-sm text-kumo-subtle">From</span>
      {/* The house select keeps a row for its hidden label; taking it out of the flow lines the select up with "From". */}
      <Select aria-label="From" value={value} onChange={onChange} options={options} size="sm" side="top" className="min-w-0 flex-1 [&_label]:absolute" disabled={disabled} />
      {chosen?.detail && (
        <span dir="ltr" className="min-w-0 shrink truncate text-xs text-kumo-subtle max-sm:hidden">
          {chosen.detail}
        </span>
      )}
    </div>
  );
}
