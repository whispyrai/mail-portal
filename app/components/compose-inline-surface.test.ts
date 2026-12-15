import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const compose = readFileSync(
	new URL("./ComposeEmail.tsx", import.meta.url),
	"utf8",
);
const editor = readFileSync(
	new URL("./RichTextEditor.tsx", import.meta.url),
	"utf8",
);

test("both surfaces render the one compose form", () => {
	// A single <form> means one useComposeForm owner, whichever chrome is mounted.
	assert.equal((compose.match(/<form\b/g) ?? []).length, 1);
	assert.equal((compose.match(/<ComposeChrome\b/g) ?? []).length, 1);
	assert.match(compose, /variant=\{variant\}/);
});

test("escape closes the inline composer through the same guarded close", () => {
	assert.match(
		compose,
		/handleInlineKeyDown = \(event: ReactKeyboardEvent<HTMLElement>\) => \{[\s\S]*?event\.key !== "Escape" \|\| event\.defaultPrevented[\s\S]*?void requestClose\(\)/,
	);
	assert.match(compose, /onKeyDown=\{handleInlineKeyDown\}/);
});
