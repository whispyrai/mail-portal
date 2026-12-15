import { Fragment } from "react";
import { bidiLine } from "../../../shared/bidi.ts";

const FIELD = /\{\{\s*([^{}]+?)\s*\}\}/g;

/**
 * A message written for many people, as written: each {{field}} a chip naming what fills it ("Quick idea for [company]"),
 * the line in the direction of its words (shared/bidi.ts).
 */
export function TemplateText({ text }: { text: string }) {
	const parts = text.split(FIELD);
	return <bdi dir={bidiLine(text.replace(/[{}]/gu, "")).dir ?? undefined}>{parts.map((part, index) => index % 2
		? <span key={index} className="mx-0.5 inline-block rounded bg-kumo-tint px-1.5 align-baseline text-[0.85em] font-medium text-kumo-strong">{part}</span>
		: <Fragment key={index}>{part}</Fragment>)}</bdi>;
}
