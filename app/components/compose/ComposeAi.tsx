import { Button, DropdownMenu, Input } from "@cloudflare/kumo";
import { ArrowCounterClockwiseIcon, SparkleIcon } from "@phosphor-icons/react";
import type { Editor } from "@tiptap/react";
import { useEffect, useRef, useState } from "react";
import { Sheet, useIsPhone } from "~/components/ui/Sheet";
import { escapeHtml } from "~/lib/html-text";
import { type AiDraft, type AiDraftRequest, type AiRefineAction, isAiHeld, useAiDraft } from "~/queries/ai";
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

/**
 * Draft with AI, inside the composer, in the AI purple. A reply drafts from the conversation in one tap; new mail asks
 * what to say first. With text selected it rewrites only the selection. Any AI change has one Undo, and a paused budget
 * or an ungrounded ask says its own words at the control. A whole draft writes itself into the body as it arrives, with
 * the body locked until the checked draft replaces it (or the body before it comes back, if drafting fails).
 */
export default function ComposeAi({
	mailboxId,
	request,
	editor,
	body,
	setBody,
	applyDraft,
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
	setSubject?(subject: string): void;
	autoStart: boolean;
}) {
	const phone = useIsPhone();
	const draft = useAiDraft();
	const [selection, setSelection] = useState<Selection | null>(null);
	const [asking, setAsking] = useState(false);
	const [notes, setNotes] = useState<AiDraft["notes"]>([]);
	const [notesOpen, setNotesOpen] = useState(false);
	const [prompt, setPrompt] = useState("");
	const [held, setHeld] = useState<string | null>(null);
	const [paused, setPaused] = useState(false);
	const [menuOpen, setMenuOpen] = useState(false);
	const [undo, setUndo] = useState<{ before: string; after: string } | null>(null);
	const requestId = useRef(0);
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

	// The undo belongs to the AI change it reverses; once the writer edits past it, it goes.
	useEffect(() => {
		if (undo && body !== undo.after) setUndo(null);
	}, [body, undo]);

	const run = async (input: AiDraftRequest, apply: (html: string, subject?: string) => void, streams = false) => {
		const id = ++requestId.current;
		const beforeHtml = editor?.getHTML();
		const before = body;
		let streamed = false;
		const onText = (text: string) => {
			if (id !== requestId.current || !editor || (!streamed && editor.getHTML() !== beforeHtml)) return;
			if (!streamed) editor.setEditable(false, false);
			streamed = true;
			apply(text.split(/\n{2,}/).map((part) => part.trim()).filter(Boolean)
				.map((part) => `<p>${escapeHtml(part).replace(/\n/g, "<br>")}</p>`).join(""));
		};
		setHeld(null);
		try {
			const result = await draft.mutateAsync({ mailboxId, request: input, onText: streams ? onText : undefined });
			if (id !== requestId.current) return;
			if (isAiHeld(result)) {
				if (streamed) setBody(before);
				setPaused(result.state === "budget_paused");
				setHeld(result.message);
				return;
			}
			if (!streamed && editor && editor.getHTML() !== beforeHtml) {
				setHeld("Your edits are still here. Draft again to try another version.");
				return;
			}
			apply(result.body, result.subject);
			if (input.kind !== "refine") {
				previousDraft.current = result.text;
				setNotes(result.notes);
			}
			// The editor reports the new body on its next update; remember what it was before.
			window.requestAnimationFrame(() => setUndo({ before, after: editor?.getHTML() ?? result.body }));
		} catch (error) {
			if (id !== requestId.current) return;
			if (streamed) setBody(before);
			setHeld(error instanceof ApiError && error.status !== 404 ? error.message : "Something went wrong. Please try again.");
		} finally {
			if (streamed) editor?.setEditable(true, false);
		}
	};

	const draftWhole = (text: string) => {
		if (!request) return;
		setAsking(false);
		const input = request(text);
		if (input.kind === "refine") return;
		setHasDrafted(true);
		void run(hasDrafted ? { ...input, regeneration: { id: crypto.randomUUID(), previous: previousDraft.current?.slice(0, 2200) } } : input, (html, subject) => {
			applyDraft(html);
			if (subject) setSubject?.(subject);
			editor?.commands.scrollIntoView();
		}, true);
	};

	const rewrite = (action: AiRefineAction) => {
		const target = selection;
		setMenuOpen(false);
		if (!target || !editor) return;
		void run({ kind: "refine", action, text: target.text }, (html) => {
			editor.chain().focus().insertContentAt({ from: target.from, to: target.to }, html).run();
		});
	};

	const started = useRef(false);
	useEffect(() => {
		if (!autoStart || started.current || !request || asksPrompt) return;
		started.current = true;
		draftWhole("");
	}, [autoStart]);

	// Nothing to draft (a forward) and nothing selected: the control waits until there is text to rewrite.
	if (!request && !selection && !undo && !held) return null;

	const busy = draft.isPending;
	const label = busy ? "Drafting…" : selection ? "Rewrite with AI" : hasDrafted ? "Regenerate" : "Draft with AI";
	const trigger = (
		<Button
			type="button"
			variant="ghost"
			size="sm"
			className={purple}
			loading={busy}
			disabled={busy || paused}
			icon={<SparkleIcon size={16} weight="fill" />}
			onClick={() => {
				if (selection) setMenuOpen(true);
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
		<div className="contents">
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
						setBody(undo.before);
						setUndo(null);
						setNotes([]);
					}}
				>
					Undo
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
