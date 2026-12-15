import { Button, DropdownMenu, Input, buttonVariants } from "@cloudflare/kumo";
import { ArrowCounterClockwiseIcon, SparkleIcon } from "@phosphor-icons/react";
import type { Editor } from "@tiptap/react";
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import type { Node as ProseNode } from "@tiptap/pm/model";
import { docHasWriting, draftNodes, locateParts, PREVIEW_META, QUIET_META, replaceDraft, restoreDocument, setSignature, writingEnd } from "~/lib/compose-document";
import { BidiText } from "~/components/ui/BidiText";
import { Sheet, useIsPhone } from "~/components/ui/Sheet";
import type { AiDraftParts } from "../../../shared/ai-draft-parts.ts";
import { type AiDraft, type AiDraftAsk, type AiRefineAction, useAiDraft, usePreparedReply } from "~/queries/ai";
import { useConversationOperation } from "~/queries/operations";
import { useCurrentActor } from "~/queries/shell";
import { useMailboxSignatureSettings } from "~/queries/mailbox-signature-settings";
import { DEFAULT_SIGN_OFF, mailboxSignature } from "../../../shared/message-parts.ts";
import { ComposeOwnerBlank } from "./ComposeOwnerBlank";
import { ApiError } from "../../../shared/api-request.ts";
import { inFlight } from "../../../shared/operation.ts";

const REWRITES: { action: AiRefineAction; label: string }[] = [
	{ action: "shorter", label: "Shorter" },
	{ action: "warmer", label: "Warmer" },
	{ action: "more-formal", label: "More formal" },
	{ action: "arabic", label: "Translate to Arabic" },
	{ action: "english", label: "Translate to English" },
];

const purple = "text-ai hover:bg-ai/10 focus-visible:ring-2 focus-visible:ring-ai/40";

type Selection = { from: number; to: number; text: string };

/** Where this composer's own AI request is: nothing asked, words streaming in, or come back without a draft and why. */
type Status = { state: "idle" } | { state: "streaming" } | { state: "held"; message: string } | { state: "failed"; message: string };
const IDLE: Status = { state: "idle" };

export default function ComposeAi({
	mailboxId,
	request,
	editor,
	autoStart,
	resumeSaved,
}: {
	mailboxId: string;
	/** What a full draft asks for; null for a composer that only rewrites (a forward). */
	request: ((prompt: string) => AiDraftAsk) | null;
	editor: Editor | null;
	autoStart: boolean;
	resumeSaved: boolean;
}) {
	const phone = useIsPhone();
	const draft = useAiDraft();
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
	const [menuOpen, setMenuOpen] = useState(false);
	const [undo, setUndo] = useState<{ before: ProseNode } | null>(null);
	// The message as it was when a draft started streaming in: what a cancelled or failed draft goes back to.
	const streamedOver = useRef<ProseNode | null>(null);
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
	const signing = useMailboxSignatureSettings(mailboxId).data;
	const prepared = usePreparedReply(mailboxId, readPrepared ? fullRequest.conversationId : undefined, readPrepared ? fullRequest.messageId : undefined);

	/**
	 * The draft's greeting and body go into the message as parts; the sign-off, signature and history stay. A mailbox
	 * that signs nothing gets the writer's name under a sign-off, so a draft never ends unsigned.
	 */
	const insertDraft = (result: AiDraft) => {
		if (!editor || editor.isDestroyed) return false;
		const before = editor.state.doc;
		editor.view.dispatch(replaceDraft(editor.state, result.parts));
		const { signOff, signature } = locateParts(editor.state.doc);
		if (signing && !mailboxSignature(signing.signature) && !signOff && !signature && actor?.name) {
			editor.view.dispatch(setSignature(editor.state, { text: actor.name }, DEFAULT_SIGN_OFF.ltr));
		}
		return !editor.state.doc.eq(before);
	};
	/** What the stream has so far, shown in the message (never saved) while the editor waits for the whole draft. */
	const showStreamed = (parts: AiDraftParts) => {
		if (!editor || editor.isDestroyed) return;
		streamedOver.current ??= editor.state.doc;
		editor.view.dispatch(replaceDraft(editor.state, parts, false).setMeta(PREVIEW_META, true));
	};
	/** The message back as it was before the stream (the finished draft, if any, then goes on as one change). */
	const endStream = () => {
		const before = streamedOver.current;
		streamedOver.current = null;
		if (!editor || editor.isDestroyed) return;
		if (!before) return;
		const tr = restoreDocument(editor.state, before, false);
		editor.view.dispatch(tr.setSelection(writingEnd(tr.doc)).setMeta(PREVIEW_META, true));
	};

	useEffect(() => {
		const result = prepared.data;
		if (!result || !prepared.isFetchedAfterMount || prepared.isFetching || !editor || started.current) return;
		const fill = () => {
			if (editor.isDestroyed || started.current || userEdited.current || docHasWriting(editor.state.doc)) return;
			started.current = true;
			const before = editor.state.doc;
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
		endStream();
	};

	useEffect(() => {
		if (!editor) return;
		const form = controls.current?.closest("form");
		const edited = (event?: Event) => {
			// The "What should it say?" prompt is not the message: writing it keeps Undo of the last draft.
			if (applying.current || (event?.target instanceof Node && controls.current?.contains(event.target))) return;
			userEdited.current = true;
			cancel();
			setUndo(null);
		};
		// A draft streaming in updates the message too, and so does the mailbox's signature arriving after the composer
		// opened (a quiet change); only the writer's own change stops it.
		const updated = ({ transaction }: { transaction: { getMeta(key: string): unknown } }) => {
			if (!transaction.getMeta(PREVIEW_META) && !transaction.getMeta(QUIET_META)) edited();
		};
		// Typing into a draft as it streams stops it: the message goes back to the writer's own words and the key lands
		// there. Send stops it the same way (submit), and sends the writer's words.
		const typing = (event: Event) => {
			if (!pending.current || !(event.target instanceof Element) || !event.target.closest("[contenteditable=true]")) return;
			if (event instanceof KeyboardEvent && (event.metaKey || event.ctrlKey || event.altKey || (event.key.length !== 1 && !["Enter", "Backspace", "Delete"].includes(event.key)))) return;
			cancel();
		};
		const typed = ["keydown", "beforeinput", "paste", "drop"] as const;
		editor.on("update", updated);
		for (const type of typed) form?.addEventListener(type, typing, true);
		form?.addEventListener("submit", cancel, true);
		form?.addEventListener("input", edited, true);
		return () => {
			editor.off("update", updated);
			for (const type of typed) form?.removeEventListener(type, typing, true);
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
		const live = () => pending.current === controller && !editor.isDestroyed;
		setStatus({ state: "streaming" });
		try {
			const result = await draft.mutateAsync({
				mailboxId, request: "conversationId" in input ? input : { ...input, composeId }, signal: controller.signal,
				progress: (_text, parts) => {
					if (input.kind !== "refine" && live()) showStreamed(parts);
				},
			});
			if (!live()) return;
			endStream();
			if (result.state !== "ready") {
				setStatus({ state: "held", message: result.message });
				return;
			}
			const before = editor.state.doc;
			applying.current = true;
			try {
				if (apply(result)) setUndo({ before });
			} finally {
				applying.current = false;
			}
			if (input.kind !== "refine") {
					setNotes(result.notes);
			}
		} catch (error) {
			if (!live()) return;
			endStream();
			setStatus({ state: "failed", message: error instanceof ApiError ? error.message : "Lost the connection. Try again." });
		} finally {
			if (pending.current === controller) {
				pending.current = null;
				setStatus((current) => (current.state === "streaming" ? IDLE : current));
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
		// A rewrite of words inside one line stays in that line; a rewrite into several lines becomes paragraphs.
		void run({ kind: "refine", action, text: target.text }, ({ parts }) => {
			const { body: paragraphs } = draftNodes(editor.state.schema, { greeting: "", body: parts.body });
			const content = paragraphs.length === 1 ? paragraphs[0]!.content : paragraphs;
			editor.view.dispatch(editor.state.tr.replaceWith(target.from, target.to, content).scrollIntoView());
			editor.view.focus();
			return true;
		});
	};

	useEffect(() => {
		if (!autoStart || started.current || userEdited.current || !request || !editor || docHasWriting(editor.state.doc)) return;
		const start = () => {
			if (editor.isDestroyed || started.current || userEdited.current || docHasWriting(editor.state.doc)) return;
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
	const label = writing ? "Writing…" : status.state === "failed" && !selection ? "Try again" : "Draft with AI";
	const trigger = (
		<Button
			type="button"
			variant="ghost"
			size="sm"
			className={`${purple} justify-start sm:min-w-32`}
			aria-busy={writing}
			disabled={writing}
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
		<Button key={action} variant="ghost" size="lg" onClick={() => rewrite(action)} className="w-full justify-start">
			{text}
		</Button>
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
							<DropdownMenu.Label>Rewrite the Selected Text</DropdownMenu.Label>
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
							applying.current = true;
							try {
								editor.view.dispatch(restoreDocument(editor.state, undo.before));
							} finally {
								applying.current = false;
							}
						}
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
							<BidiText as="dd" block text={value} className="break-words text-sm text-kumo-strong" />
						</div>)}</dl>
					{/* An admin changes them where they live; everyone else reads what this draft followed. */}
					{admin && <div className="p-2"><Link to="/team/company-notes?edit=1" className={buttonVariants({ variant: "secondary", size: "sm" })}>Edit company notes</Link></div>}
				</Sheet>
			</>}

			{held && (
				<p role="status" className="order-last min-w-0 basis-full text-xs text-ai">
					<BidiText text={held} />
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
