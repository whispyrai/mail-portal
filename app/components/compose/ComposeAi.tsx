import { Button, DropdownMenu, Input, buttonVariants } from "@cloudflare/kumo";
import { ArrowCounterClockwiseIcon, SparkleIcon } from "@phosphor-icons/react";
import type { Editor } from "@tiptap/react";
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { isolateLtrRuns } from "~/lib/bidi";
import { hasAiAuthoredContent, renderComposeSignature } from "~/lib/compose-signature";
import { replaceEditorBody } from "~/components/RichTextEditor";
import { Sheet, useIsPhone } from "~/components/ui/Sheet";
import { type AiDraft, type AiDraftAsk, type AiRefineAction, useAiDraft, usePreparedReply } from "~/queries/ai";
import { useMailboxSignatureSettings } from "~/queries/mailbox-signature-settings";
import { useConversationOperation } from "~/queries/operations";
import { useCurrentActor } from "~/queries/shell";
import { ComposeOwnerBlank } from "./ComposeOwnerBlank";
import { ApiError } from "../../../shared/api-request.ts";
import { inFlight } from "../../../shared/operation.ts";
import { OWNER_BLANK_ATTRIBUTE } from "../../../shared/owner-blanks.ts";

const REWRITES: { action: AiRefineAction; label: string }[] = [
	{ action: "shorter", label: "Shorter" },
	{ action: "warmer", label: "Warmer" },
	{ action: "more-formal", label: "More formal" },
	{ action: "arabic", label: "Translate to Arabic" },
	{ action: "english", label: "Translate to English" },
];

function draftWithIsolatedNumbers(result: AiDraft) {
	if (!/\p{Script=Arabic}/u.test(result.text)) return result.body;
	const template = document.createElement("template");
	template.innerHTML = result.body;
	const text = document.createTreeWalker(template.content, NodeFilter.SHOW_TEXT);
	for (let node = text.nextNode(); node; node = text.nextNode()) {
		if (!node.parentElement?.hasAttribute(OWNER_BLANK_ATTRIBUTE)) node.textContent = isolateLtrRuns(node.textContent ?? "");
	}
	return template.innerHTML;
}

const purple = "text-ai hover:bg-ai/10 focus-visible:ring-2 focus-visible:ring-ai/40";

type Selection = { from: number; to: number; text: string };

/** Where this composer's own AI request is: nothing asked, words streaming in, or come back without a draft and why. */
type Status = { state: "idle" } | { state: "streaming" } | { state: "held"; message: string; paused: boolean } | { state: "failed"; message: string };
const IDLE: Status = { state: "idle" };

export default function ComposeAi({
	mailboxId,
	request,
	editor,
	body,
	setBody,
	applyDraft,
	subject,
	setSubject,
	autoStart,
	resumeSaved,
	setDraftPreview,
}: {
	mailboxId: string;
	/** What a full draft asks for; null for a composer that only rewrites (a forward). */
	request: ((prompt: string) => AiDraftAsk) | null;
	editor: Editor | null;
	body: string;
	setBody(next: string): void;
	applyDraft(html: string): string;
	subject?: string;
	setSubject?(subject: string): void;
	autoStart: boolean;
	resumeSaved: boolean;
	setDraftPreview(text: string | null): void;
}) {
	const phone = useIsPhone();
	const draft = useAiDraft();
	const signature = useMailboxSignatureSettings(mailboxId).data?.signature;
	const logo = useRef(signature?.logo);
	logo.current = signature?.logo;
	const [selection, setSelection] = useState<Selection | null>(null);
	const [asking, setAsking] = useState(false);
	const [notes, setNotes] = useState<AiDraft["notes"]>([]);
	const [notesOpen, setNotesOpen] = useState(false);
	const actor = useCurrentActor().data;
	const admin = actor?.role === "ADMIN";
	const [prompt, setPrompt] = useState("");
	const [status, setStatus] = useState<Status>(IDLE);
	const busy = status.state === "streaming";
	const held = status.state === "held" || status.state === "failed" ? status.message : null;
	const paused = status.state === "held" && status.paused;
	const [menuOpen, setMenuOpen] = useState(false);
	const [undo, setUndo] = useState<{ before: string; beforeSubject?: string } | null>(null);
	const pending = useRef<AbortController | null>(null);
	const controls = useRef<HTMLDivElement>(null);
	const started = useRef(false);
	const userEdited = useRef(false);
	const applying = useRef(false);
	const [hasDrafted, setHasDrafted] = useState(false);
	const fullRequest = request?.("");
	const asksPrompt = fullRequest?.kind === "new";
	const readPrepared = fullRequest?.kind === "reply" && !autoStart && !resumeSaved && (fullRequest.threadMailboxId ?? mailboxId) === mailboxId;
	// A draft of this conversation this person asked for before the composer opened (another tab, or before a reload) is
	// still being written: its operation says so until it settles. The composer's own request streams its words here.
	const [openedAt] = useState(() => new Date().toISOString());
	// The draft this composer writes: the subject of its AI operations when it answers no conversation.
	const [composeId] = useState(() => crypto.randomUUID());
	const earlier = useConversationOperation(mailboxId, "draft", fullRequest && "conversationId" in fullRequest ? fullRequest.conversationId : undefined);
	const writingEarlier = Boolean(earlier && inFlight(earlier) && earlier.actor.id === actor?.id && earlier.createdAt < openedAt);
	const prepared = usePreparedReply(mailboxId, readPrepared ? fullRequest.conversationId : undefined, readPrepared ? fullRequest.messageId : undefined);

	const insertDraft = (result: AiDraft) => {
		if (!editor || editor.isDestroyed) return false;
		const body = draftWithIsolatedNumbers(result);
		const html = result.signOff ? body + renderComposeSignature(result.signOff, logo.current) : body;
		const before = editor.getHTML();
		const changed = applyDraft(html) !== before;
		if (result.subject) setSubject?.(result.subject);
		return changed;
	};

	useEffect(() => {
		const result = prepared.data;
		if (!result || !prepared.isFetchedAfterMount || prepared.isFetching || !editor || started.current) return;
		const fill = () => {
			if (editor.isDestroyed || started.current || userEdited.current || hasAiAuthoredContent(editor.getHTML())) return;
			started.current = true;
			const before = editor.getHTML();
			applying.current = true;
			try {
				if (insertDraft(result)) setUndo({ before });
			} finally {
				applying.current = false;
			}
			setNotes(result.notes);
		};
		if (editor.isInitialized) fill();
		else editor.on("create", fill);
		return () => { editor.off("create", fill); };
	}, [prepared.data, prepared.isFetchedAfterMount, prepared.isFetching, editor]);

	useEffect(() => {
		if (!editor) return;
		const read = () => {
			const { from, to, empty } = editor.state.selection;
			let containsBlank = false;
			if (!empty) editor.state.doc.nodesBetween(from, to, (node) => {
				if (node.type.name === ComposeOwnerBlank.name) containsBlank = true;
			});
			const text = empty || containsBlank ? "" : editor.state.doc.textBetween(from, to, "\n").trim();
			setSelection(text ? { from, to, text } : null);
		};
		editor.on("selectionUpdate", read);
		return () => {
			editor.off("selectionUpdate", read);
		};
	}, [editor]);

	const cancel = () => {
		const controller = pending.current;
		if (!controller) return;
		pending.current = null;
		controller.abort();
		setStatus(IDLE);
		setDraftPreview(null);
	};

	useEffect(() => {
		if (!editor) return;
		const form = controls.current?.closest("form");
		const edited = () => {
			if (applying.current) return;
			userEdited.current = true;
			cancel();
			setUndo(null);
		};
		editor.on("update", edited);
		form?.addEventListener("submit", cancel, true);
		form?.addEventListener("input", edited, true);
		return () => {
			editor.off("update", edited);
			form?.removeEventListener("submit", cancel, true);
			form?.removeEventListener("input", edited, true);
			if (pending.current) {
				cancel();
				started.current = false;
			}
		};
	}, [editor]);

	const run = async (input: AiDraftAsk, apply: (result: AiDraft) => boolean) => {
		if (!editor || editor.isDestroyed || pending.current) return;
		const controller = new AbortController();
		pending.current = controller;
		const subjectField = controls.current?.closest("form")?.elements.namedItem("subject");
		const beforeSubject = subjectField instanceof HTMLInputElement ? subjectField.value : subject;
		const live = () => pending.current === controller && !editor.isDestroyed;
		setStatus({ state: "streaming" });
		if (input.kind !== "refine") setDraftPreview("");
		try {
			const result = await draft.mutateAsync({
				mailboxId, request: "conversationId" in input ? input : { ...input, composeId }, signal: controller.signal,
				progress: (text) => {
					if (input.kind !== "refine" && live()) setDraftPreview(text);
				},
			});
			if (!live()) return;
			if (result.state !== "ready") {
				setStatus({ state: "held", message: result.message, paused: result.state === "budget_paused" });
				return;
			}
			const before = editor.getHTML();
			applying.current = true;
			try {
				if (apply(result)) setUndo({ before, beforeSubject: result.subject ? beforeSubject : undefined });
			} finally {
				applying.current = false;
			}
			if (input.kind !== "refine") {
					setNotes(result.notes);
			}
		} catch (error) {
			if (!live()) return;
			setStatus({ state: "failed", message: error instanceof ApiError ? error.message : "Lost the connection. Try again." });
		} finally {
			if (pending.current === controller) {
				pending.current = null;
				setStatus((current) => (current.state === "streaming" ? IDLE : current));
				setDraftPreview(null);
			}
		}
	};

	const draftWhole = (text: string) => {
		if (!request || pending.current) return;
		setAsking(false);
		started.current = true;
		const requested = request(text);
		const authored = editor ? editor.getText().split("\n")[0]?.trim() : undefined;
		const note = authored && /^(?:(?:please\s+)?(?:reply|respond|answer|draft|write)\s+in\s+\p{L}+|(?:الرد|رد|اكتب)\s+بال)/iu.test(authored) ? authored.slice(0, 2000) : undefined;
		const input = requested.kind === "reply" ? { ...requested, note } : requested;
		if (input.kind === "refine") return;
		setHasDrafted(true);
		void run(hasDrafted || Boolean(prepared.data) ? { ...input, regeneration: { id: crypto.randomUUID() } } : input, insertDraft);
	};

	const rewrite = (action: AiRefineAction) => {
		const target = selection;
		setMenuOpen(false);
		if (!target || !editor) return;
		void run({ kind: "refine", action, text: target.text }, ({ body: html }) =>
			editor.chain().focus().insertContentAt({ from: target.from, to: target.to }, html, { parseOptions: { preserveWhitespace: true } }).run());
	};

	useEffect(() => {
		if (!autoStart || started.current || userEdited.current || !request || !editor || hasAiAuthoredContent(body)) return;
		const start = () => {
			if (editor.isDestroyed || started.current || userEdited.current || hasAiAuthoredContent(editor.getHTML())) return;
			draftWhole("");
		};
		if (editor.isInitialized) start();
		else editor.on("create", start);
		return () => { editor.off("create", start); };
	}, [autoStart, editor]);

	// Nothing to draft (a forward) and nothing selected: the control waits until there is text to rewrite.
	if (!request && !selection && !undo && !held && !busy) return null;
	const writing = busy || writingEarlier;

	// One name for the one AI door: it drafts, drafts again, or (with text selected) offers rewrites of it.
	const label = writing ? "Writing…" : "Draft with AI";
	const trigger = (
		<Button
			type="button"
			variant="ghost"
			size="sm"
			className={`${purple} justify-start sm:min-w-32`}
			aria-busy={writing}
			disabled={writing || paused}
			icon={<SparkleIcon size={16} weight="fill" />}
			onClick={() => {
				if (selection) setMenuOpen(true);
				else if (asksPrompt && hasDrafted && prompt.trim()) draftWhole(prompt.trim());
				else if (asksPrompt) setAsking((open) => !open);
				else draftWhole("");
			}}
		>
			{label}
		</Button>
	);

	const rewriteOptions = REWRITES.map(({ action, label: text }) => (
		<button
			key={action}
			type="button"
			onClick={() => rewrite(action)}
			className="flex w-full items-center rounded-md px-3 py-2.5 text-start text-base text-kumo-default hover:bg-ai/10 sm:py-1.5 sm:text-sm"
		>
			{text}
		</button>
	));

	return (
		// Its pieces flow into the composer's foot; the notice and the prompt take their own row under it.
		<div ref={controls} className="contents">
			<span role="status" className="sr-only">{writing ? "Writing the draft." : ""}</span>
			{selection && !phone ? (
				<DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
					<DropdownMenu.Trigger render={trigger} />
					<DropdownMenu.Content>
						<DropdownMenu.Group>
							<DropdownMenu.Label>Rewrite the selected text</DropdownMenu.Label>
							{REWRITES.map(({ action, label: text }) => (
								<DropdownMenu.Item key={action} onClick={() => rewrite(action)}>
									{text}
								</DropdownMenu.Item>
							))}
						</DropdownMenu.Group>
					</DropdownMenu.Content>
				</DropdownMenu>
			) : (
				(request || selection ? trigger : null)
			)}
			{phone && (
				<Sheet open={menuOpen} onOpenChange={setMenuOpen} title="Rewrite the Selected Text">
					<div className="grid">{rewriteOptions}</div>
				</Sheet>
			)}
			{busy && <Button type="button" variant="ghost" size="sm" onClick={cancel}>Cancel</Button>}
			{undo && !busy && (
				<Button
					type="button"
					variant="ghost"
					size="sm"
					icon={<ArrowCounterClockwiseIcon size={16} />}
					onClick={() => {
						if (editor && !editor.isDestroyed) {
							replaceEditorBody(editor, undo.before);
						}
						setBody(undo.before);
						if (undo.beforeSubject !== undefined) setSubject?.(undo.beforeSubject);
						setUndo(null);
						setNotes([]);
					}}
				>
					{/* On a phone the arrow alone, so Discard keeps its place on the same row. */}
					<span className="max-sm:sr-only">Undo</span>
				</Button>
			)}
			{notes.length > 0 && <>
				<Button type="button" variant="ghost" size="sm" className={purple} onClick={() => setNotesOpen(true)}>Company notes</Button>
				<Sheet open={notesOpen} onOpenChange={setNotesOpen} title="Company Notes for This Draft">
					<dl className="grid gap-3 p-2">{notes.map(({ label, value }) =>
						<div key={label} className="min-w-0">
							<dt className="text-xs font-semibold">{label}</dt>
							<dd dir="auto" className="whitespace-pre-wrap break-words text-sm text-kumo-strong">{value}</dd>
						</div>)}</dl>
					{/* An admin changes them where they live; everyone else reads what this draft followed. */}
					{admin && <div className="p-2"><Link to="/team/company?edit=1" className={buttonVariants({ variant: "secondary", size: "sm" })}>Edit company notes</Link></div>}
				</Sheet>
			</>}

			{held && (
				<p role="status" dir="auto" className="order-last min-w-0 basis-full text-xs text-ai">
					{held}
				</p>
			)}
			{asking && (
				<div
					className="order-last flex min-w-0 basis-full items-end gap-2 rounded-lg border border-ai/25 bg-ai/5 p-2"
					onKeyDown={(event) => {
						if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
						event.preventDefault();
						if (prompt.trim()) draftWhole(prompt.trim());
					}}
				>
					<div className="min-w-0 flex-1">
						<Input
							aria-label="What should it say?"
							placeholder="What should it say?"
							dir="auto"
							autoFocus
							value={prompt}
							onChange={(event) => setPrompt(event.target.value)}
							className="text-base sm:text-sm"
						/>
					</div>
					<Button type="button" variant="secondary" size="base" className={purple} disabled={!prompt.trim()} onClick={() => draftWhole(prompt.trim())}>
						Draft
					</Button>
				</div>
			)}
		</div>
	);
}
