import { Node } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { LEGACY_BLANK_COLOR, OWNER_BLANK_ATTRIBUTE } from "../../../shared/owner-blanks";

function focusBlank(view: EditorView, position: number, backwards: boolean, wrap: boolean) {
	const blanks: number[] = [];
	view.state.doc.descendants((node, at) => {
		if (node.type.name === ComposeOwnerBlank.name && !node.attrs.value.trim()) blanks.push(at);
	});
	if (backwards) blanks.reverse();
	const next = blanks.find((at) => backwards ? at < position : at > position) ?? (wrap ? blanks[0] : undefined);
	if (next === undefined) return false;
	const dom = view.nodeDOM(next);
	const field = dom instanceof HTMLElement ? dom.querySelector<HTMLElement>("[role=textbox]") : null;
	field?.focus();
	return Boolean(field);
}

export const ComposeOwnerBlank = Node.create({
	name: "composeOwnerBlank",
	group: "inline",
	inline: true,
	atom: true,
	addAttributes() {
		return {
			label: { default: "", rendered: false },
			value: { default: "", rendered: false },
		};
	},
	parseHTML() {
		return [
			{
				tag: `span[${OWNER_BLANK_ATTRIBUTE}]`,
				getAttrs: (element) => ({ label: element.getAttribute(OWNER_BLANK_ATTRIBUTE) }),
			},
			{
				tag: `mark[data-color="${LEGACY_BLANK_COLOR}"]`,
				priority: 60,
				getAttrs: (element) => {
					const label = /^\[([^\[\]]+)\]$/u.exec(element.textContent.trim())?.[1];
					return label ? { label } : false;
				},
			},
		];
	},
	renderHTML({ node }) {
		const { label, value } = node.attrs;
		return value.trim() ? ["span", value.trim()] : ["span", { [OWNER_BLANK_ATTRIBUTE]: label }, label];
	},
	renderText({ node }) {
		return node.attrs.value.trim() || `[${node.attrs.label}]`;
	},
	addKeyboardShortcuts() {
		const remove = (backwards: boolean) => {
			const { state, view } = this.editor;
			if (!state.selection.empty) return false;
			const { $from } = state.selection;
			const blank = backwards ? $from.nodeBefore : $from.nodeAfter;
			if (blank?.type.name !== this.name) return false;
			const from = $from.pos - (backwards ? blank.nodeSize : 0);
			view.dispatch(state.tr.delete(from, from + blank.nodeSize));
			return true;
		};
		return {
			Backspace: () => remove(true),
			Delete: () => remove(false),
			Tab: () => focusBlank(this.editor.view, this.editor.state.selection.to, false, true),
			"Shift-Tab": () => focusBlank(this.editor.view, this.editor.state.selection.from, true, true),
		};
	},
	addNodeView() {
		return ({ node, editor, getPos }) => {
			const view = editor.view;
			const dom = document.createElement("span");
			dom.contentEditable = "false";
			// What is typed into a blank is part of the sentence: it wraps with the line around it and never clips.
			const field = document.createElement("span");
			field.contentEditable = "plaintext-only";
			field.setAttribute("role", "textbox");
			field.tabIndex = -1;
			field.dir = "auto";
			field.className = "rounded bg-ai/10 px-1.5 py-0.5 text-ai whitespace-pre-wrap break-words [box-decoration-break:clone] [-webkit-box-decoration-break:clone] outline-none focus:outline-2 focus:outline-ai empty:before:content-[attr(data-placeholder)]";
			const update = (incoming: typeof node) => {
				node = incoming;
				field.dataset.placeholder = node.attrs.label;
				field.setAttribute("aria-label", node.attrs.label);
				if (field.textContent !== node.attrs.value) field.textContent = node.attrs.value;
			};
			update(node);
			dom.appendChild(field);
			field.addEventListener("input", () => {
				const position = getPos();
				if (position == null) return;
				view.dispatch(view.state.tr.setNodeMarkup(position, undefined, { ...node.attrs, value: field.textContent ?? "" }));
			});
			// WebKit keeps the caret in the message when a blank inside it is clicked, so the click focuses it. A blank that
			// is not focused is always empty (leaving one turns what was typed into words), so its caret starts at its start.
			field.addEventListener("mousedown", (event) => {
				if (document.activeElement === field) return;
				event.preventDefault();
				field.focus();
			});
			field.addEventListener("blur", () => {
				const position = getPos();
				const value = node.attrs.value.trim();
				if (position == null || !value || editor.isDestroyed) return;
				const tr = view.state.tr.replaceWith(position, position + node.nodeSize, view.state.schema.text(value, node.marks));
				view.dispatch(tr.setMeta("addToHistory", false));
			});
			field.addEventListener("keydown", (event) => {
				if (event.isComposing) return;
				const position = getPos();
				if (position == null) return;
				if ((event.key === "Backspace" || event.key === "Delete") && !field.textContent) {
					event.preventDefault();
					view.dispatch(view.state.tr.delete(position, position + node.nodeSize));
					view.focus();
				} else if (event.key === "Tab") {
					if (focusBlank(view, position, event.shiftKey, false)) event.preventDefault();
				} else if (event.key === "Enter" || event.key === "Escape") {
					event.preventDefault();
					event.stopPropagation();
					if (event.key === "Enter" && focusBlank(view, position, false, false)) return;
					view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, position + node.nodeSize)));
					view.focus();
				}
			});
			return {
				dom,
				update(next) {
					if (next.type !== node.type) return false;
					update(next);
					return true;
				},
				stopEvent: (event) => event.target instanceof globalThis.Node && field.contains(event.target),
				ignoreMutation: () => true,
			};
		};
	},
});
