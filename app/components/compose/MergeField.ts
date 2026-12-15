import { Node } from "@tiptap/core";
import { bidiLine } from "../../../shared/bidi.ts";
import { MERGE_FIELD_ATTRIBUTE, MERGE_FIELD_LABEL_ATTRIBUTE } from "../../../shared/bulk-template.ts";

/**
 * A merge field in a message to many people ("Company" in "Quick idea for [Company]"): one typed node in the subject or
 * the message, a chip with the column's name that each person's copy fills with their value. Backspace and Delete take
 * it whole, like a word; its key never meets the words around it, so an Arabic sentence cannot split it.
 */
export const MergeField = Node.create({
	name: "mergeField",
	group: "inline",
	inline: true,
	atom: true,
	addAttributes() {
		return {
			key: { default: "", rendered: false },
			label: { default: "", rendered: false },
		};
	},
	parseHTML() {
		return [{
			tag: `span[${MERGE_FIELD_ATTRIBUTE}]`,
			getAttrs: (element) => {
				const key = element.getAttribute(MERGE_FIELD_ATTRIBUTE) ?? "";
				return { key, label: element.getAttribute(MERGE_FIELD_LABEL_ATTRIBUTE) || key };
			},
		}];
	},
	renderHTML({ node }) {
		const { key, label } = node.attrs;
		return ["span", { [MERGE_FIELD_ATTRIBUTE]: key, [MERGE_FIELD_LABEL_ATTRIBUTE]: label }, `{{${key}}}`];
	},
	renderText({ node }) {
		return `{{${node.attrs.key}}}`;
	},
	addKeyboardShortcuts() {
		const remove = (backwards: boolean) => {
			const { state, view } = this.editor;
			if (!state.selection.empty) return false;
			const { $from } = state.selection;
			const field = backwards ? $from.nodeBefore : $from.nodeAfter;
			if (field?.type.name !== this.name) return false;
			const from = $from.pos - (backwards ? field.nodeSize : 0);
			view.dispatch(state.tr.delete(from, from + field.nodeSize));
			return true;
		};
		return { Backspace: () => remove(true), Delete: () => remove(false) };
	},
	addNodeView() {
		return ({ node }) => {
			const dom = document.createElement("span");
			dom.contentEditable = "false";
			dom.className = "mx-0.5 inline-block rounded bg-kumo-tint px-1.5 align-baseline text-[0.85em] font-medium text-kumo-strong";
			const draw = (label: string) => {
				dom.textContent = label;
				dom.dir = bidiLine(label).dir ?? "auto";
			};
			draw(node.attrs.label);
			return {
				dom,
				update(next) {
					if (next.type !== node.type) return false;
					draw(next.attrs.label);
					return true;
				},
			};
		};
	},
});
