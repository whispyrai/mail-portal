import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

/**
 * S1's static half of "no layout shift on interaction": nothing is placed by waiting. Late content is reserved or
 * followed by measuring (ResizeObserver, a body's sized event, holdPlace), so no timer callback may read or write
 * geometry. The live half (every interaction target holds within 1px while late content lands) is
 * no-layout-shift-on-interaction-snapshot.test.js.
 */
const GEOMETRY = /\b(?:scroll(?:Top|Left|To|By|IntoView)|getBoundingClientRect|offset(?:Height|Width|Top|Left)|client(?:Height|Width)|scrollHeight|style\.(?:height|width|top|left|minHeight|maxHeight|transform)|set(?:Height|Offset|Rect|Top))\b/;
const TIMERS = new Set(["setTimeout", "setInterval"]);

/** Every timer in `text` whose callback (inline, or a function named in the same file) touches geometry. */
export function timedPlacements(file: string, text: string) {
	const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
	const named = new Map<string, ts.Node>();
	const collect = (node: ts.Node) => {
		if ((ts.isFunctionDeclaration(node) || ts.isVariableDeclaration(node)) && node.name && ts.isIdentifier(node.name)) named.set(node.name.text, node);
		ts.forEachChild(node, collect);
	};
	collect(source);
	const found: string[] = [];
	const visit = (node: ts.Node) => {
		if (ts.isCallExpression(node) && TIMERS.has(node.expression.getText(source).replace(/^(?:window|globalThis|self)\./, ""))) {
			const callback = node.arguments[0];
			const body = callback && ts.isIdentifier(callback) ? named.get(callback.text) : callback;
			const touched = body?.getText(source).match(GEOMETRY)?.[0];
			if (touched) found.push(`${file}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1} ${touched}`);
		}
		ts.forEachChild(node, visit);
	};
	visit(source);
	return found;
}

const sources = globSync("app/**/*.{ts,tsx}").filter((file) => !/\.test\.tsx?$/.test(file));

test("no timer places anything: late content is reserved or followed by measuring", () => {
	assert.deepEqual(sources.flatMap((file) => timedPlacements(file, readFileSync(file, "utf8"))), []);
});

test("the replaced placement waits and the second and third scroll memories stay gone", () => {
	const gone = /\b(?:BRIEF_WAIT_MS|BODY_WAIT_MS|settledConversations|measuredHeights|listScroll|ScrollRestoration)\b/;
	assert.deepEqual(sources.filter((file) => gone.test(readFileSync(file, "utf8"))), []);
});

test("every overlay goes through the one layer: no hand-rolled listbox", () => {
	const handRolled = sources.filter((file) => {
		const text = readFileSync(file, "utf8");
		return /\srole="listbox"/.test(text) && !/(?:Popover|Combobox|CommandPalette|Select)\.(?:Popup|List|Content)/.test(text);
	});
	assert.deepEqual(handRolled, []);
});

test("the detector catches each way a timer can place", () => {
	const cases = {
		"inline scroll": "setTimeout(() => list.scrollTop = top, 100);",
		"named reveal": "const reveal = () => el.scrollIntoView(); window.setTimeout(reveal, 1500);",
		"frame then wait": "requestAnimationFrame(() => setTimeout(() => setHeight(frame.offsetHeight)));",
		"interval measure": "setInterval(function () { box.getBoundingClientRect(); }, 50);",
	};
	for (const [name, code] of Object.entries(cases)) assert.equal(timedPlacements(`${name}.ts`, code).length, 1, name);
	assert.deepEqual(timedPlacements("measured.ts", "new ResizeObserver(() => list.scrollTop = top); setTimeout(() => toast.close(), 4000);"), []);
});
