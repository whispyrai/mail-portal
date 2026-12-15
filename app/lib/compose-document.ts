import { Extension, Node, mergeAttributes } from "@tiptap/core";
import Document from "@tiptap/extension-document";
import Paragraph from "@tiptap/extension-paragraph";
import type { DOMOutputSpec, Node as ProseNode, Schema } from "@tiptap/pm/model";
import { NodeSelection, Plugin, PluginKey, TextSelection, type EditorState, type Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import type { AiDraftBodyNode } from "../../shared/ai-draft-parts.ts";
import { bidiParagraphs, bidiRuns, textDirection, type Direction } from "../../shared/bidi.ts";
import { isSignatureLogoUrl } from "../../shared/mailbox-signature-settings.ts";
import {
	MESSAGE_PART_ATTRIBUTE,
	QUOTED_KIND_ATTRIBUTE,
	QUOTED_STYLE,
	SIGN_OFF_EDITED_ATTRIBUTE,
	SIGNATURE_LOGO_ATTRIBUTE,
	signatureFromHtml,
	signOffFor,
	type SignatureBlock,
} from "../../shared/message-parts.ts";

/**
 * The composer's document is the message's parts: an optional greeting line, the body (any blocks, owner blanks
 * inline), one optional sign-off line, the From mailbox's signature block and the quoted history, in that order. The
 * schema itself allows at most one of each, so no edit, paste, Undo or From change can ever make two sign-offs.
 */
export const PART_NODES = {
	greeting: "messageGreeting",
	signOff: "messageSignOff",
	signature: "messageSignature",
	quoted: "messageQuoted",
} as const;
const { greeting: GREETING, signOff: SIGN_OFF, signature: SIGNATURE, quoted: QUOTED } = PART_NODES;
export const OWNER_BLANK_NODE = "composeOwnerBlank";

/** Set on a transaction that changes the parts on purpose (signature, sign-off, a draft, a restore). */
export const PARTS_META = "messageParts";
/** A change the writer did not make (the signature arriving with the settings): the message is not edited by it. */
export const QUIET_META = "messagePartsQuiet";
/** A draft still streaming in: shown in the editor, never saved. */
export const PREVIEW_META = "messagePartsPreview";
const HISTORY_META = "history$";

const partSelector = (tag: string, name: string) => `${tag}[${MESSAGE_PART_ATTRIBUTE}="${name}"]`;
const dirOf = (text: string) => textDirection(text) ?? undefined;

export const MessageDocument = Document.extend({
	content: `${GREETING}? block+ ${SIGN_OFF}? ${SIGNATURE}? ${QUOTED}?`,
});

/** Every paragraph is written with its own direction, so the sent mail reads as the composer did. */
export const MessageParagraph = Paragraph.extend({
	renderHTML({ node, HTMLAttributes }) {
		return ["p", mergeAttributes(HTMLAttributes, { dir: dirOf(node.textContent) }), 0];
	},
});

const lineNode = (name: string, part: string) => Node.create({
	name,
	content: "text*",
	marks: "",
	defining: true,
	parseHTML: () => [{ tag: partSelector("p", part), priority: 70 }],
});

export const MessageGreeting = lineNode(GREETING, "greeting").extend({
	renderHTML({ node }) {
		return ["p", { [MESSAGE_PART_ATTRIBUTE]: "greeting", dir: dirOf(node.textContent) }, 0];
	},
});

export const MessageSignOff = lineNode(SIGN_OFF, "sign-off").extend({
	addAttributes() {
		return {
			edited: {
				default: false,
				parseHTML: (element: HTMLElement) => element.hasAttribute(SIGN_OFF_EDITED_ATTRIBUTE),
				renderHTML: () => ({}),
			},
		};
	},
	renderHTML({ node }) {
		return ["p", {
			[MESSAGE_PART_ATTRIBUTE]: "sign-off",
			...(node.attrs.edited ? { [SIGN_OFF_EDITED_ATTRIBUTE]: "" } : {}),
			dir: dirOf(node.textContent),
		}, 0];
	},
});

export function signatureSpec(block: SignatureBlock): DOMOutputSpec {
	const dir = dirOf(block.text);
	const lines = bidiParagraphs(block.text).map(({ dir: own, runs }): DOMOutputSpec => ["div", { dir: own }, runs.map(({ text }) => text).join("") || ["br"]]);
	const logo: DOMOutputSpec[] = block.logo ? [["div", ["img", {
		[SIGNATURE_LOGO_ATTRIBUTE]: "", src: block.logo.url, alt: block.logo.alt, width: "48", height: "48",
		style: "display:inline-block;width:48px;height:48px;border:0",
	}]]] : [];
	return ["div", { [MESSAGE_PART_ATTRIBUTE]: "signature", dir }, ...lines, ...logo];
}

export const signatureBlockOf = (node: ProseNode): SignatureBlock => ({
	text: node.attrs.text,
	...(node.attrs.logo ? { logo: node.attrs.logo } : {}),
});

/** The From mailbox's signature: owned by the settings, so it is one block the caret never enters. */
export const MessageSignature = Node.create({
	name: SIGNATURE,
	atom: true,
	selectable: false,
	draggable: false,
	addAttributes() {
		return { text: { default: "" }, logo: { default: null } };
	},
	parseHTML() {
		return [{
			tag: partSelector("div", "signature"),
			priority: 70,
			getAttrs: (element: HTMLElement) => {
				const block = signatureFromHtml(element.innerHTML);
				return { text: block.text, logo: block.logo && isSignatureLogoUrl(block.logo.url) ? block.logo : null };
			},
		}];
	},
	renderHTML({ node }) {
		return signatureSpec(signatureBlockOf(node));
	},
	renderText({ node }) {
		return node.attrs.text;
	},
});

/** The history a forward carries: someone else's words, after everything written for this message. */
export const MessageQuoted = Node.create({
	name: QUOTED,
	content: "block+",
	defining: true,
	isolating: true,
	addAttributes() {
		return { kind: { default: "forward" } };
	},
	parseHTML() {
		return [{ tag: partSelector("div", "quoted"), priority: 70 }];
	},
	renderHTML({ node }) {
		return ["div", { [MESSAGE_PART_ATTRIBUTE]: "quoted", [QUOTED_KIND_ATTRIBUTE]: node.attrs.kind, style: QUOTED_STYLE }, 0];
	},
});

type Located = { node: ProseNode; pos: number };
export type DocParts = {
	greeting: Located | null;
	signOff: Located | null;
	signature: Located | null;
	quoted: Located | null;
	/** Where the body starts and ends: the blocks between the greeting and the sign-off. */
	bodyFrom: number;
	bodyTo: number;
};

export function locateParts(doc: ProseNode): DocParts {
	const found: Record<string, Located | null> = {};
	doc.forEach((node, pos) => {
		if (Object.values(PART_NODES).includes(node.type.name as never)) found[node.type.name] = { node, pos };
	});
	const greeting = found[GREETING] ?? null;
	const signOff = found[SIGN_OFF] ?? null;
	const signature = found[SIGNATURE] ?? null;
	const quoted = found[QUOTED] ?? null;
	return {
		greeting, signOff, signature, quoted,
		bodyFrom: greeting ? greeting.pos + greeting.node.nodeSize : 0,
		bodyTo: (signOff ?? signature ?? quoted)?.pos ?? doc.content.size,
	};
}

/** The text written for this message (greeting and body) whose direction the sign-off follows. */
export function writtenText(doc: ProseNode) {
	const parts = locateParts(doc);
	return `${parts.greeting?.node.textContent ?? ""}\n${doc.textBetween(parts.bodyFrom, parts.bodyTo, "\n", "\n")}`;
}

export const messageDirection = (doc: ProseNode): Direction | null => textDirection(writtenText(doc));

export function docBlankCount(doc: ProseNode) {
	const { bodyFrom, bodyTo } = locateParts(doc);
	let count = 0;
	doc.nodesBetween(bodyFrom, bodyTo, (node) => {
		if (node.type.name === OWNER_BLANK_NODE && !String(node.attrs.value ?? "").trim()) count++;
	});
	return count;
}

/** Whether anything is written for this message: words, an image or a blank (the signature and history are not). */
export function docHasWriting(doc: ProseNode) {
	const parts = locateParts(doc);
	if (parts.greeting?.node.textContent.trim()) return true;
	let found = false;
	doc.nodesBetween(parts.bodyFrom, parts.bodyTo, (node) => {
		if (found) return false;
		if ((node.isText && node.text?.trim()) || (node.isLeaf && !node.isText && node.type.name !== "hardBreak")) found = true;
		return !found;
	});
	return found;
}

const programmatic = (tr: Transaction, history = false) => tr.setMeta(PARTS_META, true).setMeta("addToHistory", history);

/**
 * The From mailbox's signature and sign-off, put in place or taken out (a mailbox with no signature, a writer who
 * removed it). A sign-off the writer edited stays theirs; one the code wrote follows the mailbox and the language
 * (the language of the message, or `dir` before anything is written: the language of the mail being answered).
 * Never a step Undo takes back: Undo is for what was written, and an Undo that brought back an earlier mailbox's
 * sign-off would make two. A removed signature comes back with Insert signature.
 */
export function setSignature(state: EditorState, signature: SignatureBlock | null, closing: string,
	{ dir = null }: { dir?: Direction | null } = {}): Transaction {
	const { schema } = state;
	const tr = programmatic(state.tr);
	let parts = locateParts(tr.doc);
	if (parts.signature) tr.delete(parts.signature.pos, parts.signature.pos + parts.signature.node.nodeSize);
	parts = locateParts(tr.doc);
	const text = signature ? signOffFor(closing, messageDirection(tr.doc) ?? dir) : "";
	if (parts.signOff && !parts.signOff.node.attrs.edited) {
		const { pos, node } = parts.signOff;
		if (text) tr.replaceWith(pos, pos + node.nodeSize, schema.nodes[SIGN_OFF]!.create({ edited: false }, schema.text(text)));
		else tr.delete(pos, pos + node.nodeSize);
	} else if (!parts.signOff && text) {
		tr.insert(parts.bodyTo, schema.nodes[SIGN_OFF]!.create({ edited: false }, schema.text(text)));
	}
	if (signature) {
		parts = locateParts(tr.doc);
		const at = parts.quoted?.pos ?? tr.doc.content.size;
		tr.insert(at, schema.nodes[SIGNATURE]!.create({ text: signature.text, logo: signature.logo ?? null }));
	}
	return tr;
}

/** A code-written sign-off in the language the message is now written in; null when it already is. */
export function localizeSignOff(state: EditorState, closing: string): Transaction | null {
	const { signOff } = locateParts(state.doc);
	if (!closing || !signOff || signOff.node.attrs.edited) return null;
	const dir = messageDirection(state.doc);
	// Until something is written, the sign-off keeps the language it opened in (the language of the mail answered).
	if (!dir) return null;
	const text = signOffFor(closing, dir);
	if (!text || text === signOff.node.textContent) return null;
	const { pos, node } = signOff;
	return programmatic(state.tr).replaceWith(pos + 1, pos + node.nodeSize - 1, state.schema.text(text));
}

/** An AI draft's greeting and body as nodes; each line of its text is a paragraph and each blank an owner blank. */
export function draftNodes(schema: Schema, draft: { greeting: string; body: AiDraftBodyNode[] }) {
	const paragraphs: ProseNode[][] = [[]];
	for (const node of draft.body) {
		if (node.kind === "blank") {
			paragraphs.at(-1)!.push(schema.nodes[OWNER_BLANK_NODE]!.create({ label: node.label }));
			continue;
		}
		node.text.split("\n").forEach((line, index) => {
			if (index > 0) paragraphs.push([]);
			if (line) paragraphs.at(-1)!.push(schema.text(line));
		});
	}
	while (paragraphs.length > 1 && !paragraphs[0]!.length) paragraphs.shift();
	while (paragraphs.length > 1 && !paragraphs.at(-1)!.length) paragraphs.pop();
	const greeting = draft.greeting.trim();
	return {
		greeting: greeting ? schema.nodes[GREETING]!.create(null, schema.text(greeting)) : null,
		body: paragraphs.map((content) => schema.nodes.paragraph!.create(null, content)),
	};
}

/** A draft takes the greeting and the body; the sign-off, signature and history stay as they are. */
export function replaceDraft(state: EditorState, draft: { greeting: string; body: AiDraftBodyNode[] }, history = true): Transaction {
	const nodes = draftNodes(state.schema, draft);
	const parts = locateParts(state.doc);
	const from = parts.greeting?.pos ?? 0;
	return programmatic(state.tr, history).replaceWith(from, parts.bodyTo, [...(nodes.greeting ? [nodes.greeting] : []), ...nodes.body]);
}

/** Puts an earlier greeting and body back (Undo of a draft, the end of a preview); the sign-off and signature stay as they are now. */
export function restoreDocument(state: EditorState, doc: ProseNode, history = true): Transaction {
	return programmatic(state.tr, history).replaceWith(0, locateParts(state.doc).bodyTo, doc.slice(0, locateParts(doc).bodyTo).content);
}

/** The sign-off and signature as they stand: the writer's edits never add, take or change either. */
const partCounts = (doc: ProseNode) => {
	const { signOff, signature } = locateParts(doc);
	return JSON.stringify([signOff ? 1 : 0, signature?.node.attrs ?? 0]);
};

/** The forwarded history may be taken out by the writer (Select All inside it, then Delete), never added or doubled. */
const quotedKept = (before: ProseNode, after: ProseNode) => !locateParts(after).quoted || Boolean(locateParts(before).quoted);

/** Where the writing ends: the end of the body, above the sign-off, the signature and any forwarded history. */
export const writingEnd = (doc: ProseNode) => TextSelection.near(doc.resolve(locateParts(doc).bodyTo), -1);

/** A selection that starts in the body and ends past it would take the sign-off with it; it stops where the body does. */
function bodySelection(state: EditorState) {
	const parts = locateParts(state.doc);
	return TextSelection.between(state.doc.resolve(0), state.doc.resolve(parts.bodyTo), -1);
}

/**
 * The rules that keep the parts whole while the writer edits: the sign-off, signature and history change only on
 * purpose (or by the editor's own Undo of such a change); Select All takes what is written, never the signature;
 * the sign-off is never merged into a body line; and a sign-off the writer types into becomes theirs.
 */
export const MessageParts = Extension.create<{ closing: () => string }>({
	name: "messageParts",
	addOptions() {
		return { closing: () => "" };
	},
	addKeyboardShortcuts() {
		const atEdge = (name: string, start: boolean) => {
			const { selection } = this.editor.state;
			if (!selection.empty) return false;
			const { $from } = selection;
			return $from.parent.type.name === name && (start ? $from.parentOffset === 0 : $from.parentOffset === $from.parent.content.size);
		};
		const emptyPart = (name: string) => {
			const { $from } = this.editor.state.selection;
			if ($from.parent.type.name !== name || $from.parent.content.size) return false;
			const pos = $from.before();
			const tr = programmatic(this.editor.state.tr, true).delete(pos, pos + $from.parent.nodeSize);
			const target = name === GREETING ? 0 : Math.max(0, pos - 1);
			this.editor.view.dispatch(tr.setSelection(TextSelection.near(tr.doc.resolve(Math.min(target, tr.doc.content.size)), -1)));
			return true;
		};
		const toBodyEnd = () => {
			const { state, view } = this.editor;
			view.dispatch(state.tr.setSelection(TextSelection.near(state.doc.resolve(locateParts(state.doc).bodyTo), -1)));
			return true;
		};
		return {
			// Select All takes what the caret is in: the writing, or the forwarded history as one block (Delete takes it out).
			"Mod-a": () => {
				const { state, view } = this.editor;
				const { quoted } = locateParts(state.doc);
				const inQuoted = quoted && state.selection.from > quoted.pos && state.selection.from < quoted.pos + quoted.node.nodeSize;
				view.dispatch(state.tr.setSelection(inQuoted ? NodeSelection.create(state.doc, quoted.pos) : bodySelection(state)));
				return true;
			},
			Backspace: () => emptyPart(GREETING) || emptyPart(SIGN_OFF) || (atEdge(SIGN_OFF, true) && toBodyEnd()),
			Enter: () => {
				const { state, view } = this.editor;
				const { $from } = state.selection;
				if ($from.parent.type.name === SIGN_OFF) return true;
				if ($from.parent.type.name !== GREETING) return false;
				const after = $from.after();
				const tr = state.tr.insert(after, state.schema.nodes.paragraph!.create());
				view.dispatch(tr.setSelection(TextSelection.create(tr.doc, after + 1)));
				return true;
			},
			Delete: () => {
				const { $from, empty } = this.editor.state.selection;
				const parts = locateParts(this.editor.state.doc);
				return empty && $from.parentOffset === $from.parent.content.size && $from.after() === parts.bodyTo && Boolean(parts.signOff);
			},
		};
	},
	addProseMirrorPlugins() {
		const closing = this.options.closing;
		return [
			new Plugin({
				key: new PluginKey("messagePartGuard"),
				filterTransaction: (tr, state) => !tr.docChanged || Boolean(tr.getMeta(PARTS_META) || tr.getMeta(HISTORY_META)) ||
					(partCounts(state.doc) === partCounts(tr.doc) && quotedKept(state.doc, tr.doc)),
				appendTransaction: (transactions, before, state) => {
					if (!transactions.some((tr) => tr.docChanged)) return null;
					const typedInto = transactions.some((tr) => !tr.getMeta(PARTS_META) && !tr.getMeta(HISTORY_META));
					const was = locateParts(before.doc).signOff;
					const now = locateParts(state.doc).signOff;
					if (typedInto && was && now && !now.node.attrs.edited && was.node.textContent !== now.node.textContent) {
						return state.tr.setNodeAttribute(now.pos, "edited", true).setMeta(PARTS_META, true);
					}
					return localizeSignOff(state, closing());
				},
				props: {
					// What is pasted is words for the body: another message's parts never arrive as this one's.
					transformPastedHTML: (html) => html.replace(new RegExp(`\\s${MESSAGE_PART_ATTRIBUTE}=(["'])[^"']*\\1`, "giu"), ""),
				},
			}),
		];
	},
});

/**
 * Each line of the message reads in its own direction (a blank line keeps the direction above it), and inside a line
 * each run of the other direction is isolated: one rule with the bidi text component and the sent HTML. View only.
 */
export const MessageDirection = Extension.create({
	name: "messageDirection",
	addProseMirrorPlugins() {
		return [new Plugin({
			key: new PluginKey("messageDirection"),
			props: {
				decorations: ({ doc }) => {
					let above = messageDirection(doc);
					const decorations: Decoration[] = [];
					doc.descendants((node, pos) => {
						if (!node.isTextblock) return node.type.name !== SIGNATURE;
						const own = textDirection(node.textContent);
						const dir = own ?? above;
						if (own) above = own;
						if (dir) decorations.push(Decoration.node(pos, pos + node.nodeSize, { dir }));
						node.forEach((child, offset) => {
							if (!child.isText || !dir) return;
							let at = pos + 1 + offset;
							for (const run of bidiRuns(child.text ?? "", dir)) {
								if (run.dir) decorations.push(Decoration.inline(at, at + run.text.length, { dir: run.dir, nodeName: "span" }));
								at += run.text.length;
							}
						});
						return false;
					});
					return DecorationSet.create(doc, decorations);
				},
			},
		})];
	},
});

export const MESSAGE_EXTENSIONS = [MessageDocument, MessageParagraph, MessageGreeting, MessageSignOff, MessageSignature, MessageQuoted, MessageParts, MessageDirection];
