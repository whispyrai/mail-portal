import { parseOwnerBlanks } from "./owner-blanks.ts";

export type AiDraftBodyNode =
	| { kind: "text"; text: string }
	| { kind: "blank"; id: string; label: string };

export type AiDraftParts = {
	greeting: string;
	body: AiDraftBodyNode[];
};

export function aiDraftParts(greeting: string, rawBody: string): AiDraftParts {
	const { text, ownerBlanks } = parseOwnerBlanks(rawBody);
	const body: AiDraftBodyNode[] = [];
	const occurrences = new Map<string, number>();
	let cursor = 0;
	for (const { start, end, label } of ownerBlanks) {
		if (start > cursor) body.push({ kind: "text", text: text.slice(cursor, start) });
		const index = occurrences.get(label) ?? 0;
		occurrences.set(label, index + 1);
		body.push({ kind: "blank", id: `${label}:${index}`, label });
		cursor = end;
	}
	if (cursor < text.length) body.push({ kind: "text", text: text.slice(cursor) });
	return { greeting, body };
}
