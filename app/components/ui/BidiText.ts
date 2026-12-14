import { createElement, Fragment, type ReactNode } from "react";
import { bidiLine, bidiParagraphs, type BidiParagraph } from "../../../shared/bidi.ts";

type Props = {
	text: string;
	/** Each line its own paragraph (a Brief line, a note, a body); otherwise one isolated line (a subject, a name, a row). */
	block?: boolean;
	/** The element that holds the text and takes its direction; a block defaults to a div, a line to a <bdi>. */
	as?: "span" | "p" | "div" | "h1" | "h2" | "h3" | "dd" | "li" | "strong";
	className?: string;
	title?: string;
	/** Draws a run's words (search matches marked); the runs and their directions stay this component's. */
	highlight?: (text: string) => ReactNode;
};

const plain = (text: string): ReactNode => text;
const runsOf = ({ runs }: BidiParagraph, highlight: (text: string) => ReactNode): ReactNode[] => runs.map(({ text, dir }, index) =>
	dir ? createElement("bdi", { key: index, dir }, highlight(text)) : createElement(Fragment, { key: index }, highlight(text)));

/**
 * Every piece of text that can be in either direction is drawn through this: each paragraph reads in its own
 * direction, "Re:" and its colon stay together, a phone number keeps its digit groups and a name stays in the script
 * the person wrote it in, inside an Arabic or an English line. The rule is `shared/bidi.ts`, the same the composer
 * and the sent mail use.
 */
export function BidiText({ text, block = false, as, className, title, highlight = plain }: Props) {
	if (!block) {
		const line = bidiLine(text.replace(/\s*\n\s*/gu, " "));
		// An element with its own dir is isolated from the text around it, as a <bdi> is.
		return createElement(as ?? "bdi", { dir: line.dir ?? undefined, className, title }, ...runsOf(line, highlight));
	}
	return createElement(as ?? "div", { className, title }, ...bidiParagraphs(text).map((paragraph, index) =>
		createElement("span", { key: index, dir: paragraph.dir ?? undefined, className: "block" },
			...(paragraph.runs.some(({ text: part }) => part) ? runsOf(paragraph, highlight) : [createElement("br", { key: "empty" })]))));
}

/**
 * The same block drawn as DOM, for a view outside React's render (an editor node view): each paragraph its own
 * direction, each other-direction run isolated, an empty line kept as a line.
 */
export function bidiBlockElement(text: string, className = ""): HTMLElement {
	const box = document.createElement("div");
	box.className = className;
	for (const { dir, runs } of bidiParagraphs(text)) {
		const line = document.createElement("span");
		line.className = "block";
		if (dir) line.dir = dir;
		if (!runs.some(({ text: part }) => part)) line.appendChild(document.createElement("br"));
		for (const run of runs) {
			if (!run.dir) {
				line.appendChild(document.createTextNode(run.text));
				continue;
			}
			const isolate = document.createElement("bdi");
			isolate.dir = run.dir;
			isolate.textContent = run.text;
			line.appendChild(isolate);
		}
		box.appendChild(line);
	}
	return box;
}
