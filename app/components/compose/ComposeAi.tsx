import { Button, DropdownMenu, Input, buttonVariants } from "@cloudflare/kumo";
import { ArrowCounterClockwiseIcon, SparkleIcon } from "@phosphor-icons/react";
import type { Editor } from "@tiptap/react";
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { hasAiAuthoredContent } from "~/lib/compose-signature";
import { Sheet, useIsPhone } from "~/components/ui/Sheet";
import { type AiDraft, type AiDraftRequest, type AiRefineAction, isAiHeld, useAiDraft } from "~/queries/ai";
import { useCurrentActor } from "~/queries/shell";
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

function resetEditorHistory(editor: Editor) {
	if (editor.isDestroyed) return;
	const state = editor.state;
	const withoutHistory = state.plugins.filter((plugin) => !plugin.getState(state)?.done || !plugin.getState(state)?.undone);
	if (withoutHistory.length === state.plugins.length) return;
	editor.view.updateState(state.reconfigure({ plugins: withoutHistory }).reconfigure({ plugins: state.plugins }));
}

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
	applyDraft(html: string): void;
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
	const [paused, setPaused] = useState(false);
	const [menuOpen, setMenuOpen] = useState(false);
	const [undo, setUndo] = useState<{ before: string; beforeSubject?: string } | null>(null);
	const pending = useRef<AbortController | null>(null);
	const controls = useRef<HTMLDivElement>(null);
	const started = useRef(false);
	const [busy, setBusy] = useState(false);
	const previousDraft = useRef<string>(undefined);
	const [hasDrafted, setHasDrafted] = useState(false);
	const asksPrompt = request !== null && request("").kind === "new";

	useEffect(() => {
		if (!editor) return;
		const read = () => {
			const { from, to, empty } = editor.state.selection;
			const text = empty ? "" : editor.state.doc.textBetween(from, to, "\n").trim();
			setSelection(text ? { from, to, text } : null);
		};
		editor.on("selectionUpdate", read);
		return () => {
			editor.off("selectionUpdate", read);
		};
	}, [editor]);

	useEffect(() => {
		if (!editor) return;
		const cancel = () => {
			if (!pending.current) return;
			pending.current.abort();
			pending.current = null;
			setBusy(false);
		};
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
		try {
			const result = await draft.mutateAsync({ mailboxId, request: input, signal: controller.signal });
			if (!live()) return;
			pending.current = null;
			if (isAiHeld(result)) {
				setPaused(result.state === "budget_paused");
				setHeld(result.message);
				return;
			}
			const before = editor.getHTML();
			const afterApply = () => {
				if (editor.isDestroyed || editor.getHTML() === before) return;
				resetEditorHistory(editor);
				setUndo({ before, beforeSubject: result.subject ? beforeSubject : undefined });
			};
			if (input.kind === "refine") {
				apply(result.body, result.subject);
				afterApply();
			} else {
				// Full drafts arrive in a controlled editor update, after the compose signature is applied.
				const committed: Parameters<Editor["on"]>[1] = () => {
					if (editor.isDestroyed || editor.getHTML() === before) return;
					editor.off("transaction", committed);
					afterApply();
				};
				editor.on("transaction", committed);
				apply(result.body, result.subject);
				previousDraft.current = result.text;
				setNotes(result.notes);
				window.setTimeout(() => editor.off("transaction", committed), 1000);
			}
		} catch (error) {
			if (!live()) return;
			setHeld(error instanceof ApiError && error.status !== 404 ? error.message : "Couldn't write the draft.");
		} finally {
			if (pending.current === controller) pending.current = null;
			if (!controller.signal.aborted) setBusy(false);
		}
	};

	const draftWhole = (text: string, automatic = false) => {
		if (!request) return;
		setAsking(false);
		const requested = request(text);
		const input = automatic && requested.kind === "reply" ? { ...requested, automatic: true } : requested;
		if (input.kind === "refine") return;
		if (!automatic) setHasDrafted(true);
		void run(hasDrafted || previousDraft.current ? { ...input, regeneration: { id: crypto.randomUUID(), previous: previousDraft.current?.slice(0, 2200) } } : input, (html, subject) => {
			applyDraft(html);
			if (subject) setSubject?.(subject);
			editor?.commands.scrollIntoView();
		});
	};

	const rewrite = (action: AiRefineAction) => {
		const target = selection;
		setMenuOpen(false);
		if (!target || !editor) return;
		void run({ kind: "refine", action, text: target.text }, (html) => {
			editor.chain().focus().insertContentAt({ from: target.from, to: target.to }, html).run();
		});
	};

	useEffect(() => {
		if (!autoStart || started.current || !request || asksPrompt || !editor || hasAiAuthoredContent(body)) return;
		// The inline editor can remount while the From identity and saved draft are restored.
		const start = window.setTimeout(() => {
			if (editor.isDestroyed || hasAiAuthoredContent(editor.getHTML())) return;
			started.current = true;
			draftWhole("", true);
		}, 120);
		return () => window.clearTimeout(start);
	}, [autoStart, editor]);

	// Nothing to draft (a forward) and nothing selected: the control waits until there is text to rewrite.
	if (!request && !selection && !undo && !held) return null;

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
			<span role="status" className="sr-only">{busy ? "Writing and checking the draft." : ""}</span>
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
				trigger
			)}
			{phone && (
				<Sheet open={menuOpen} onOpenChange={setMenuOpen} title="Rewrite the Selected Text">
					<div className="grid">{rewriteOptions}</div>
				</Sheet>
			)}
			{undo && (
				<Button
					type="button"
					variant="ghost"
					size="sm"
					icon={<ArrowCounterClockwiseIcon size={16} />}
					onClick={() => {
						if (editor && !editor.isDestroyed) {
							editor.commands.setContent(undo.before, { emitUpdate: false });
							resetEditorHistory(editor);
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
