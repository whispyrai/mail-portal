import { Button, Tooltip, TooltipProvider } from "@cloudflare/kumo";
import { XIcon } from "@phosphor-icons/react";
import type { NodeViewRenderer } from "@tiptap/core";
import { createRoot } from "react-dom/client";
import { textDirection } from "../../../shared/bidi.ts";
import { setSignature, signatureBlockOf, writingEnd } from "~/lib/compose-document";
import { bidiBlockElement } from "~/components/ui/BidiText";

/**
 * The From mailbox's signature as the writer sees it in the message: the lines and logo that go out, one block the
 * caret never enters. Its text is edited in Settings; here it can only be taken off (Add signature puts it back).
 * Drawn as DOM, at once: a signature put in while React commits (settings arriving, a From change, a draft loading)
 * never asks React to render mid-commit. Only the remove button is React, in a box already its size.
 */
export const signatureNodeView: NodeViewRenderer = ({ node, editor }) => {
	const dom = document.createElement("div");
	dom.contentEditable = "false";
	dom.dataset.signatureView = "";
	dom.className = "group/signature relative flex items-start gap-2 text-kumo-strong";
	const lines = document.createElement("div");
	lines.className = "min-w-0 flex-1";
	const remove = document.createElement("span");
	remove.className = "flex size-5 shrink-0 items-center justify-center";
	dom.appendChild(lines);
	dom.appendChild(remove);

	let current = node;
	const draw = () => {
		const block = signatureBlockOf(current);
		dom.dir = textDirection(block.text) ?? "";
		const logo = block.logo && Object.assign(document.createElement("img"), {
			src: block.logo.url, alt: block.logo.alt, width: 48, height: 48, className: "mt-1 size-12",
		});
		lines.replaceChildren(bidiBlockElement(block.text), ...(logo ? [logo] : []));
	};
	draw();

	const root = createRoot(remove);
	root.render(
		<TooltipProvider>
			<Tooltip content="Remove signature" side="top" asChild>
				<Button
					type="button"
					variant="ghost"
					shape="square"
					size="xs"
					icon={<XIcon size={14} />}
					aria-label="Remove signature"
					className="shrink-0 text-kumo-subtle"
					tabIndex={-1}
					onClick={() => editor.view.dispatch(setSignature(editor.state, null, ""))}
				/>
			</Tooltip>
		</TooltipProvider>,
	);

	// The signature is not written here: a press on it puts the caret at the end of the writing, as a press below would.
	dom.addEventListener("mousedown", (event) => {
		if (event.target instanceof Node && remove.contains(event.target)) return;
		event.preventDefault();
		editor.view.dispatch(editor.state.tr.setSelection(writingEnd(editor.state.doc)));
		editor.view.focus();
	});

	return {
		dom,
		update(next) {
			if (next.type !== current.type) return false;
			current = next;
			draw();
			return true;
		},
		stopEvent: (event) => event.target instanceof Node && remove.contains(event.target),
		ignoreMutation: () => true,
		// Unmounting while React renders is refused; the button goes once this render is over.
		destroy: () => queueMicrotask(() => root.unmount()),
	};
};
