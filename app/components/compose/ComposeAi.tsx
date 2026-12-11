import { Button, DropdownMenu, Input, buttonVariants } from "@cloudflare/kumo";
import { ArrowCounterClockwiseIcon, SparkleIcon } from "@phosphor-icons/react";
import type { Editor } from "@tiptap/react";
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { hasAiAuthoredContent } from "~/lib/compose-signature";
import { replaceEditorBody } from "~/components/RichTextEditor";
import { Sheet, useIsPhone } from "~/components/ui/Sheet";
import { type AiDraft, type AiDraftRequest, type AiRefineAction, useAiDraft, useDraftAvailability } from "~/queries/ai";
import { useCurrentActor } from "~/queries/shell";
import { ComposeOwnerBlank } from "./ComposeOwnerBlank";
import { ApiError } from "../../../shared/api-request.ts";

const REWRITES: { action: AiRefineAction; label: string }[] = [
	{ action: "shorter", label: "Shorter" },
	{ action: "warmer", label: "Warmer" },
	{ action: "more-formal", label: "More formal" },
	{ action: "arabic", label: "Translate to Arabic" },
	{ action: "english", label: "Translate to English" },
];

const purple = "text-ai hover:bg-ai/10 focus-visible:ring-2 focus-visible:ring-ai/40";

type Selection = { from: number; to: number; text: string };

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
}: {
	mailboxId: string;
	/** What a full draft asks for; null for a composer that only rewrites (a forward). */
	request: ((prompt: string) => AiDraftRequest) | null;
	editor: Editor | null;
	body: string;
	setBody(next: string): void;
	applyDraft(html: string): string;
	subject?: string;
	setSubject?(subject: string): void;
	autoStart: boolean;
}) {
	const phone = useIsPhone();
	const draft = useAiDraft();
	const [selection, setSelection] = useState<Selection | null>(null);
	const [asking, setAsking] = useState(false);
	const [notes, setNotes] = useState<AiDraft["notes"]>([]);
	const [notesOpen, setNotesOpen] = useState(false);
	const admin = useCurrentActor().data?.role === "ADMIN";
	const [prompt, setPrompt] = useState("");
	const [held, setHeld] = useState<string | null>(null);
	const [writeAnyway, setWriteAnyway] = useState(false);
	const [automaticallyAbstained, setAutomaticallyAbstained] = useState(false);
	const [paused, setPaused] = useState(false);
	const [menuOpen, setMenuOpen] = useState(false);
	const [undo, setUndo] = useState<{ before: string; beforeSubject?: string } | null>(null);
	const pending = useRef<AbortController | null>(null);
	const controls = useRef<HTMLDivElement>(null);
	const started = useRef(false);
	const [busy, setBusy] = useState(false);
	const previousDraft = useRef<string>(undefined);
	const [hasDrafted, setHasDrafted] = useState(false);
	const fullRequest = request?.("");
	const asksPrompt = fullRequest?.kind === "new";
	const availability = useDraftAvailability(mailboxId, fullRequest, !autoStart);
	const replyAvailable = !automaticallyAbstained && (autoStart || fullRequest?.kind !== "reply" ||
		availability.data?.availability === "manual" || availability.data?.availability === "automatic");
	const shouldPrefill = autoStart || availability.data?.availability === "automatic";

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
		setBusy(false);
	};

	useEffect(() => {
		if (!editor) return;
		const form = controls.current?.closest("form");
		const edited = () => {
			cancel();
			setUndo(null);
		};
		editor.on("update", edited);
		form?.addEventListener("submit", cancel, true);
		form?.addEventListener("input", cancel, true);
		return () => {
			editor.off("update", edited);
			form?.removeEventListener("submit", cancel, true);
			form?.removeEventListener("input", cancel, true);
			if (pending.current) {
				pending.current.abort();
				pending.current = null;
				started.current = false;
				setBusy(false);
			}
		};
	}, [editor]);

	const run = async (input: AiDraftRequest, apply: (html: string, subject?: string) => void) => {
		if (!editor || pending.current) return;
		const controller = new AbortController();
		pending.current = controller;
		const subjectField = controls.current?.closest("form")?.elements.namedItem("subject");
		const beforeSubject = subjectField instanceof HTMLInputElement ? subjectField.value : subject;
		const live = () => pending.current === controller && !editor.isDestroyed;
		setBusy(true);
		setHeld(null);
		setWriteAnyway(false);
		const timer = window.setTimeout(() => {
			if (!live()) return;
			cancel();
			setHeld("Couldn’t write this one. Try again.");
		}, 30_000);
		try {
			const result = await draft.mutateAsync({ mailboxId, request: input, signal: controller.signal });
			if (!live()) return;
			pending.current = null;
			if (result.state !== "ready") {
				if (input.kind === "reply" && input.automatic) {
					if (result.state === "nothing_to_answer") setAutomaticallyAbstained(true);
					return;
				}
				setWriteAnyway(result.state === "nothing_to_answer" && result.canWriteAnyway);
				setPaused(result.state === "budget_paused");
				setHeld(result.message);
				return;
			}
			const before = editor.getHTML();
			apply(result.body, result.subject);
			if (editor.getHTML() !== before) setUndo({ before, beforeSubject: result.subject ? beforeSubject : undefined });
			if (input.kind !== "refine") {
				previousDraft.current = result.text;
				setNotes(result.notes);
			}
		} catch (error) {
			if (!live()) return;
			setHeld(error instanceof ApiError && error.status < 500 && error.status !== 404 ? error.message : "Couldn’t write this one. Try again.");
		} finally {
			window.clearTimeout(timer);
			if (pending.current === controller) pending.current = null;
			if (!controller.signal.aborted) setBusy(false);
		}
	};

	const draftWhole = (text: string, automatic = false, force = false) => {
		if (!request) return;
		setAsking(false);
		const requested = request(text);
		const input = requested.kind === "reply" ? { ...requested, automatic, writeAnyway: force } : requested;
		if (input.kind === "refine") return;
		if (!automatic) setHasDrafted(true);
		void run(hasDrafted || previousDraft.current ? { ...input, regeneration: { id: crypto.randomUUID(), previous: previousDraft.current?.slice(0, 2200) } } : input, (html, subject) => {
			if (editor) replaceEditorBody(editor, applyDraft(html));
			if (subject) setSubject?.(subject);
		});
	};

	const rewrite = (action: AiRefineAction) => {
		const target = selection;
		setMenuOpen(false);
		if (!target || !editor) return;
		void run({ kind: "refine", action, text: target.text }, (html) => {
			editor.chain().focus().insertContentAt({ from: target.from, to: target.to }, html, { parseOptions: { preserveWhitespace: true } }).run();
		});
	};

	useEffect(() => {
		if (!shouldPrefill || started.current || !request || asksPrompt || !editor || hasAiAuthoredContent(body)) return;
		// The inline editor can remount while the From identity and saved draft are restored.
		const start = window.setTimeout(() => {
			if (editor.isDestroyed || hasAiAuthoredContent(editor.getHTML())) return;
			started.current = true;
			draftWhole("", true);
		}, 120);
		return () => window.clearTimeout(start);
	}, [shouldPrefill, editor]);

	// Nothing to draft (a forward) and nothing selected: the control waits until there is text to rewrite.
	if ((!request || !replyAvailable) && !selection && !undo && !held && !busy) return null;

	// One name for the one AI door: it drafts, drafts again, or (with text selected) offers rewrites of it.
	const label = busy ? "Writing…" : "Draft with AI";
	const trigger = (
		<Button
			type="button"
			variant="ghost"
			size="sm"
			className={`${purple} justify-start sm:min-w-32`}
			aria-busy={busy}
			disabled={busy || paused}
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
			<span role="status" className="sr-only">{busy ? "Writing the draft." : ""}</span>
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
				(replyAvailable || selection ? trigger : null)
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
					{held}{writeAnyway && <button type="button" className="ms-2 underline" onClick={() => draftWhole("", false, true)}>Write anyway</button>}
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
