// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import { Button, DropdownMenu, Input, Popover, Tooltip } from "@cloudflare/kumo";
import {
	ArrowClockwiseIcon,
	ArrowCounterClockwiseIcon,
	DotsThreeIcon,
	type Icon,
	LinkBreakIcon,
	LinkSimpleIcon,
	ListBulletsIcon,
	ListNumbersIcon,
	ImageIcon,
	MinusIcon,
	QuotesIcon,
	TextBIcon,
	TextItalicIcon,
	TextStrikethroughIcon,
	TextUnderlineIcon,
} from "@phosphor-icons/react";
import { Color } from "@tiptap/extension-color";
import Highlight from "@tiptap/extension-highlight";
import TextAlign from "@tiptap/extension-text-align";
import { TextStyle } from "@tiptap/extension-text-style";
import { TextSelection } from "@tiptap/pm/state";
import { EditorContent, useEditor, type Editor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { consumeComposeEditorFileTransfer } from "~/lib/compose-file-transfer";
import {
	MANAGED_INLINE_IMAGE_VERSION,
	type InlineImageInsertion,
} from "~/lib/compose-inline-images";
import { InlineImagePreviewRegistry } from "~/lib/inline-image-preview-registry";
import {
	locateParts,
	MessageDirection,
	MessageDocument,
	MessageGreeting,
	MessageParagraph,
	MessageParts,
	MessageQuoted,
	MessageSignature,
	MessageSignOff,
	messageDirection,
	PARTS_META,
	writingEnd,
	PREVIEW_META,
	QUIET_META,
} from "~/lib/compose-document";
import { htmlToParts } from "../../shared/message-parts.ts";
import { ComposeOwnerBlank } from "./compose/ComposeOwnerBlank";
import { MergeField } from "./compose/MergeField";
import { signatureNodeView } from "./compose/SignatureBlockView";
import { ManagedInlineImage } from "./ManagedInlineImage";

interface RichTextEditorProps {
	value: string;
	/** What the writer changed (typing, a draft they asked for, a From change). */
	onChange: (value: string) => void;
	/** What changed without the writer (the signature arriving with the mailbox settings). */
	onQuietChange?: (value: string) => void;
	/** The From mailbox's closing line, which a code-written sign-off follows into the language of the message. */
	closing?: string;
	onFiles?: (files: File[]) => void;
	onInlineImages?: (files: File[]) => InlineImageInsertion[];
	inlineImagePreviews?: Readonly<Record<string, string>>;
	fileTransfersDisabled?: boolean;
	/** Places the caret above any quoted or forwarded tail when the editor mounts. */
	autoFocus?: boolean;
	/** A reply: one line that grows with what is written, no formatting bar (shortcuts still format). */
	compact?: boolean;
	/** Hands the editor to the composer, which reads and replaces the selection for AI rewrites. */
	onEditor?: (editor: Editor) => void;
}

/** The space between the parts is the parts' own (never blank lines), the same as the sent mail's (message-parts). */
const PART_SPACING = "[&_[data-mail-part=greeting]]:mb-[1em] [&_[data-mail-part=sign-off]]:mt-[1em] [&_.node-messageSignature]:mt-[1em] [&_[data-mail-part=sign-off]+.node-messageSignature]:mt-0";

/** An empty reply says what it is for; ProseMirror renders an empty document as one paragraph holding one break. */
const EMPTY_REPLY_PROMPT =
	"[&>p:only-child:has(>br:only-child)]:before:float-start [&>p:only-child:has(>br:only-child)]:before:h-0 [&>p:only-child:has(>br:only-child)]:before:pointer-events-none [&>p:only-child:has(>br:only-child)]:before:text-kumo-subtle [&>p:only-child:has(>br:only-child)]:before:content-['Write_a_reply']";


const focusAtAuthoredEnd = new WeakSet<Editor>();

export function replaceEditorBody(editor: Editor, html: string, preserveSelection = false) {
	const { anchor, head } = editor.state.selection;
	if (!preserveSelection && !editor.view.hasFocus()) focusAtAuthoredEnd.add(editor);
	editor.chain().setContent(html, { emitUpdate: false, parseOptions: { preserveWhitespace: true } })
		.command(({ tr }) => {
			tr.setMeta(PARTS_META, true);
			const { doc } = tr;
			const selection = preserveSelection && Math.max(anchor, head) <= doc.content.size
				? TextSelection.between(doc.resolve(anchor), doc.resolve(head))
				: writingEnd(doc);
			tr.setSelection(selection).setMeta("addToHistory", false);
			return true;
		}).run();
}

export default function RichTextEditor({
	value,
	onChange,
	onQuietChange,
	closing = "",
	onFiles,
	onInlineImages,
	inlineImagePreviews = {},
	fileTransfersDisabled = false,
	autoFocus = false,
	compact = false,
	onEditor,
}: RichTextEditorProps) {
	const onFilesRef = useRef(onFiles);
	onFilesRef.current = onFiles;
	const onInlineImagesRef = useRef(onInlineImages);
	onInlineImagesRef.current = onInlineImages;
	const fileTransfersDisabledRef = useRef(fileTransfersDisabled);
	fileTransfersDisabledRef.current = fileTransfersDisabled;
	const editorRef = useRef<Editor | null>(null);
	const closingRef = useRef(closing);
	closingRef.current = closing;
	// The last body this editor reported. When it comes back as `value` it is an echo, not a change from outside:
	// the writer may already have typed past it, and putting it back would move their cursor.
	const emittedRef = useRef(value);
	const imageInputRef = useRef<HTMLInputElement>(null);
	const toolbarRef = useRef<HTMLDivElement>(null);
	const previewRegistryRef = useRef<InlineImagePreviewRegistry | null>(null);
	if (!previewRegistryRef.current) {
		previewRegistryRef.current = new InlineImagePreviewRegistry();
	}
	const previewRegistry = previewRegistryRef.current;

	const insertInlineImages = useCallback(
		(insertions: InlineImageInsertion[], position: number) => {
			if (insertions.length === 0 || !editorRef.current) return;
			editorRef.current
				.chain()
				.insertContentAt(position, insertions.map((insertion) => ({
					type: "image",
					attrs: {
						src: `cid:${insertion.contentId}`,
						alt: insertion.alt,
						managed: MANAGED_INLINE_IMAGE_VERSION,
					},
				})))
				.run();
		},
		[],
	);

	const consumeEditorFiles = useCallback((
		event: ClipboardEvent | DragEvent,
		position: number,
	) => {
		if (!onFilesRef.current && !onInlineImagesRef.current) return false;
		const result = consumeComposeEditorFileTransfer(event, {
			addInlineImages: (files) => {
				if (fileTransfersDisabledRef.current) return [];
				if (onInlineImagesRef.current) return onInlineImagesRef.current(files);
				onFilesRef.current?.(files);
				return [];
			},
		});
		if (result.consumed) insertInlineImages(result.inlineInsertions, position);
		return result.consumed;
	}, [insertInlineImages]);

	const editor = useEditor({
		// The caret goes to the start once the editor exists. TipTap's own autofocus builds its selection before it focuses
		// the page, and WebKit can change the document while taking focus, which leaves that selection stale.
		onCreate: ({ editor }) => {
			if (!autoFocus) return;
			editor.view.dispatch(editor.state.tr.setSelection(TextSelection.atStart(editor.state.doc)).scrollIntoView());
			editor.view.focus();
		},
		extensions: [
			// StarterKit brings Underline and Link; registering them again makes TipTap warn and doubles their shortcuts.
			// The document and its paragraphs are the message's parts (compose-document).
			StarterKit.configure({ link: { openOnClick: false }, document: false, paragraph: false }),
			MessageDocument,
			MessageParagraph.configure({ HTMLAttributes: { style: "margin-block:0" } }),
			MessageGreeting,
			MessageSignOff,
			MessageSignature.extend({ addNodeView: () => signatureNodeView }),
			MessageQuoted,
			MessageParts.configure({ closing: () => closingRef.current }),
			MessageDirection,
			ComposeOwnerBlank,
			MergeField,
			TextAlign.configure({ types: ["heading", "paragraph"] }),
				ManagedInlineImage.configure({
					inline: true,
					previewRegistry,
			}),
			TextStyle,
			Color,
			Highlight.configure({ multicolor: true }),
		],
		content: value,
		parseOptions: { preserveWhitespace: true },
		editorProps: {
			// An inline reply's Send row is pinned to the bottom of the conversation: the line being typed stays above it.
			scrollMargin: compact ? { top: 16, right: 0, bottom: 140, left: 0 } : 16,
			scrollThreshold: compact ? { top: 16, right: 0, bottom: 140, left: 0 } : 16,
			handleDOMEvents: {
				pointerdown: () => {
					const current = editorRef.current;
					if (current) focusAtAuthoredEnd.delete(current);
					return false;
				},
				focus: (view) => {
					const current = editorRef.current;
					if (current && focusAtAuthoredEnd.delete(current)) {
						// The focus can arrive inside another command (TipTap's focus command on WebKit focuses the page before it
						// dispatches its own selection), so the caret moves once that command is done.
						queueMicrotask(() => {
							if (current.isDestroyed) return;
							view.dispatch(view.state.tr.setSelection(writingEnd(view.state.doc)));
							view.focus();
						});
					}
					return false;
				},
				mousedown: (view, event) => {
					const first = view.state.doc.firstChild;
					if (event.button !== 0 || first?.type.name !== "paragraph" ||
						first.content.content.some((node) => node.type.name !== "hardBreak") ||
						!locateParts(view.state.doc).signature) return false;
					// Blank space belongs to the empty writing line, not the footer.
					event.preventDefault();
					view.dispatch(view.state.tr.setSelection(TextSelection.atStart(view.state.doc)));
					view.focus();
					return true;
				},
			},
			handlePaste: (view, event) => {
				return consumeEditorFiles(event, view.state.selection.from);
			},
			handleDrop: (view, event) => {
				const position = view.posAtCoords({
					left: event.clientX,
					top: event.clientY,
				})?.pos ?? view.state.selection.from;
				return consumeEditorFiles(event, position);
			},
			attributes: ({ doc }) => {
				return {
					"aria-label": "Message body",
					dir: messageDirection(doc) ?? "auto",
					class: `prose prose-sm max-w-none whitespace-pre-wrap focus:outline-none break-words text-base leading-[1.6] sm:text-sm ${compact ? `px-1 py-1 ${EMPTY_REPLY_PROMPT}` : "min-h-[180px] p-3"}  [&_blockquote]:border-s-2 [&_blockquote]:border-kumo-line [&_blockquote]:ps-3 [&_blockquote]:text-kumo-subtle [&_blockquote]:bg-kumo-tint [&_blockquote]:py-1 [&_blockquote]:my-2 [&_blockquote]:text-xs [&_blockquote]:rounded-e-sm ${PART_SPACING}`,
				};
			},
		},
		onUpdate: ({ editor, transaction }) => {
			// A draft still streaming in is shown, never saved: the finished draft is the change.
			if (transaction.getMeta(PREVIEW_META)) return;
			emittedRef.current = editor.getHTML();
			(transaction.getMeta(QUIET_META) ? onQuietChange ?? onChange : onChange)(emittedRef.current);
		},
	});
	editorRef.current = editor;
	const onEditorRef = useRef(onEditor);
	onEditorRef.current = onEditor;
	useEffect(() => {
		if (editor) onEditorRef.current?.(editor);
	}, [editor]);

	useEffect(() => {
		previewRegistry.replace(inlineImagePreviews);
	}, [inlineImagePreviews, previewRegistry]);

	useLayoutEffect(() => {
		if (!editor || editor.isDestroyed) return;
		if (value !== emittedRef.current && value !== editor.getHTML()) {
			const written = (html: string) => {
				const { greeting, body } = htmlToParts(html);
				return `${greeting}\n${body}`;
			};
			replaceEditorBody(editor, value, written(value) === written(editor.getHTML()));
		}
		emittedRef.current = value;
	}, [value, editor]);

	if (!editor) return null;

	if (compact) return <EditorContent editor={editor} />;

	const chain = () => editor.chain().focus();
	// On a phone the strip keeps what is used most and the rest sits in More, so it never scrolls sideways.
	const tools: Array<{ label: string; icon: Icon; active?: string; run: () => void; disabled?: boolean; phone?: boolean; groupEnd?: boolean }> = [
		{ label: "Bold", icon: TextBIcon, active: "bold", run: () => chain().toggleBold().run(), phone: true },
		{ label: "Italic", icon: TextItalicIcon, active: "italic", run: () => chain().toggleItalic().run(), phone: true },
		{ label: "Underline", icon: TextUnderlineIcon, active: "underline", run: () => chain().toggleUnderline().run(), phone: true },
		{ label: "Strikethrough", icon: TextStrikethroughIcon, active: "strike", run: () => chain().toggleStrike().run(), groupEnd: true },
		{ label: "Bullet list", icon: ListBulletsIcon, active: "bulletList", run: () => chain().toggleBulletList().run(), phone: true },
		{ label: "Numbered list", icon: ListNumbersIcon, active: "orderedList", run: () => chain().toggleOrderedList().run(), phone: true, groupEnd: true },
		{ label: "Quote", icon: QuotesIcon, active: "blockquote", run: () => chain().toggleBlockquote().run() },
		{ label: "Horizontal line", icon: MinusIcon, run: () => chain().setHorizontalRule().run() },
		{ label: "Undo", icon: ArrowCounterClockwiseIcon, run: () => chain().undo().run(), disabled: !editor.can().undo() },
		{ label: "Redo", icon: ArrowClockwiseIcon, run: () => chain().redo().run(), disabled: !editor.can().redo() },
	];
	const tool = (item: (typeof tools)[number]) => (
		<Tooltip key={item.label} content={item.label} side="bottom" asChild>
			<Button
				type="button"
				variant={item.active && editor.isActive(item.active) ? "secondary" : "ghost"}
				shape="square"
				size="sm"
				icon={<item.icon size={16} />}
				onClick={item.run}
				disabled={item.disabled}
				aria-label={item.label}
				aria-pressed={item.active ? editor.isActive(item.active) : undefined}
				className={item.phone ? undefined : "max-sm:hidden"}
				tabIndex={-1}
			/>
		</Tooltip>
	);
	const toolbarButtons = () =>
		[...(toolbarRef.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? [])].filter((button) => button.offsetParent !== null);
	const walkToolbar = (event: React.KeyboardEvent<HTMLDivElement>) => {
		const buttons = toolbarButtons();
		const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
		if (at < 0) return;
		const forward = getComputedStyle(event.currentTarget).direction === "rtl" ? "ArrowLeft" : "ArrowRight";
		const backward = forward === "ArrowRight" ? "ArrowLeft" : "ArrowRight";
		const next: number | undefined = { [forward]: at + 1, [backward]: at - 1, Home: 0, End: buttons.length - 1 }[event.key];
		if (event.key === "Escape") {
			event.preventDefault();
			editor.commands.focus();
		} else if (next !== undefined) {
			event.preventDefault();
			buttons[(next + buttons.length) % buttons.length]?.focus();
		}
	};
	const divider = (className = "") => <div className={`mx-1 h-5 w-px shrink-0 bg-kumo-fill ${className}`} />;

	return (
		<div
			className="flex h-full flex-col overflow-hidden rounded-lg border border-kumo-line focus-within:ring-2 focus-within:ring-kumo-ring"
			onKeyDown={(event) => {
				if (event.altKey && event.key === "F10") {
					event.preventDefault();
					toolbarButtons()[0]?.focus();
				}
			}}
		>
			{/* Tab goes from Subject straight to the body; the strip is reached with Alt+F10 and walked with the arrow keys. */}
			<div
				ref={toolbarRef}
				className="flex shrink-0 items-center gap-0.5 border-b border-kumo-line bg-kumo-recessed px-2 py-1"
				role="toolbar"
				aria-label="Message formatting"
				aria-keyshortcuts="Alt+F10"
				onKeyDown={walkToolbar}
			>
				{tools.slice(0, 6).map((item) => (
					<span key={item.label} className="contents">
						{tool(item)}
						{item.groupEnd && divider(item.phone ? "" : "max-sm:hidden")}
					</span>
				))}
				<LinkTool editor={editor} />
				<Tooltip content="Insert image" side="bottom" asChild>
					<Button
						type="button"
						variant="ghost"
						shape="square"
						size="sm"
						icon={<ImageIcon size={16} />}
						onClick={() => imageInputRef.current?.click()}
						aria-label="Insert image"
						disabled={fileTransfersDisabled}
						tabIndex={-1}
					/>
				</Tooltip>
				{tools.slice(6, 8).map(tool)}
				{divider("max-sm:hidden")}
				{tools.slice(8).map(tool)}
				<DropdownMenu>
					<DropdownMenu.Trigger
						render={
							<Button type="button" variant="ghost" shape="square" size="sm" icon={<DotsThreeIcon size={16} weight="bold" />} aria-label="More formatting" className="sm:hidden" tabIndex={-1} />
						}
					/>
					<DropdownMenu.Content side="bottom" align="end">
						{tools.filter((item) => !item.phone).map((item) => (
							<DropdownMenu.Item key={item.label} icon={item.icon} disabled={item.disabled} onClick={item.run}>
								{item.label}
							</DropdownMenu.Item>
						))}
					</DropdownMenu.Content>
				</DropdownMenu>
				<input
					ref={imageInputRef}
					type="file"
					accept="image/*"
					multiple
					disabled={fileTransfersDisabled}
					className="hidden"
					aria-label="Choose images to insert"
					onChange={(event) => {
						if (fileTransfersDisabledRef.current) {
							event.target.value = "";
							return;
						}
						const files = Array.from(event.target.files ?? []);
						const position = editor.state.selection.from;
						const insertions = onInlineImagesRef.current?.(files) ?? [];
						insertInlineImages(insertions, position);
						event.target.value = "";
					}}
				/>
			</div>

			<div className="flex-1 overflow-y-auto">
				<EditorContent editor={editor} />
			</div>
		</div>
	);
}

/** Link: the address is typed in place, beside the button, and an empty address removes the link. */
function LinkTool({ editor }: { editor: Editor }) {
	const [open, setOpen] = useState(false);
	const [href, setHref] = useState("");
	const active = editor.isActive("link");
	const apply = () => {
		const url = href.trim();
		const link = editor.chain().focus().extendMarkRange("link");
		if (url) link.setLink({ href: /^[a-z][a-z0-9+.-]*:/i.test(url) ? url : `https://${url}` }).run();
		else link.unsetLink().run();
		setOpen(false);
	};
	return (
		<Popover
			open={open}
			onOpenChange={(next) => {
				if (next) setHref(editor.getAttributes("link").href ?? "");
				setOpen(next);
			}}
		>
			<Popover.Trigger asChild>
				<Button type="button" variant={active ? "secondary" : "ghost"} shape="square" size="sm" icon={<LinkSimpleIcon size={16} />} aria-label="Link" aria-pressed={active} tabIndex={-1} />
			</Popover.Trigger>
			<Popover.Content side="bottom" align="start" className="w-72 p-3">
				<form
					className="grid gap-2"
					onSubmit={(event) => {
						event.preventDefault();
						event.stopPropagation();
						apply();
					}}
				>
					<Input aria-label="Link address" placeholder="Paste or type a link" value={href} onChange={(event) => setHref(event.target.value)} autoFocus inputMode="url" className="text-base sm:text-sm" />
					<div className="flex justify-end gap-2">
						{active && (
							<Button type="button" variant="ghost" size="sm" icon={<LinkBreakIcon size={16} />} onClick={() => { setHref(""); editor.chain().focus().extendMarkRange("link").unsetLink().run(); setOpen(false); }}>
								Remove link
							</Button>
						)}
						<Button type="submit" variant="primary" size="sm">
							Apply
						</Button>
					</div>
				</form>
			</Popover.Content>
		</Popover>
	);
}
