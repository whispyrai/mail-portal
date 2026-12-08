import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = readFileSync(new URL("./RecipientCombobox.tsx", import.meta.url), "utf8");

test("recipient combobox exposes the complete accessible listbox contract", () => {
	for (const contract of [
		/role="combobox"/,
		/aria-autocomplete="list"/,
		/aria-controls=/,
		/aria-expanded=/,
		/aria-activedescendant=/,
		/role="listbox"/,
		/role="option"/,
		/aria-selected=/,
		/aria-live="polite"/,
		/htmlFor=\{id\}/,
		/autoFocus=\{autoFocus\}/,
		/aria-required=\{required \|\| undefined\}/,
	]) assert.match(source, contract);
	assert.doesNotMatch(source, /autoComplete="off"/);
	// Recipients live in chips, so a native `required` on the empty text input
	// would block sending a message that already has recipients.
	assert.doesNotMatch(source, /\srequired=\{required\}/);
});

test("Enter, separators, paste and leaving the field all commit the address", () => {
	// Cmd/Ctrl+Enter is handled before suggestions: it commits exactly what
	// was typed, synchronously, and lets the send shortcut run.
	assert.match(
		source,
		/if \(event\.key === "Enter" && \(event\.metaKey \|\| event\.ctrlKey\)\) \{\s*if \(draft\.trim\(\)\) addRecipients\(draft, true\);\s*return;\s*\}\s*const action = applyRecipientComboboxKeyEvent\(/,
	);
	assert.match(source, /if \(flush\) flushSync\(apply\)/);
	// Plain Enter never submits the form.
	assert.match(source, /case "Enter":\s*\/\/[^\n]*\n\s*event\.preventDefault\(\);/);
	assert.match(source, /splitFinishedRecipients\(text\)/);
	assert.match(source, /onPaste=\{handlePaste\}/);
	// Pasting over a selection replaces it.
	assert.match(
		source,
		/addRecipients\(`\$\{draft\.slice\(0, start\)\}\$\{pasted\}\$\{draft\.slice\(end\)\}`\)/,
	);
	assert.match(source, /onBlur=\{\(\) => \{\s*if \(draft\.trim\(\)\) addRecipients\(draft\);/);
	// Backspace marks the last chip before removing it.
	assert.match(source, /setSelectedChip\(chips\.length - 1\)/);
});

test("an address already in another field is not duplicated, and the writer is told", () => {
	assert.match(source, /if \(other === field\) continue;/);
	assert.match(source, /is already in \$\{elsewhere\.get\(normalizedAddress\(duplicate\)\)\}\./);
	// Announced too, so a screen reader hears who was left out of a mixed paste.
	assert.match(
		source,
		/\{notice && \(\s*<p role="status" aria-live="polite" className="mt-1 text-xs text-kumo-subtle">\s*\{notice\}\s*<\/p>/,
	);
});

test("a typed address is never swapped for a suggestion once it has an @", () => {
	assert.match(source, /const preselectsSuggestion = token\.length > 0 && !token\.includes\("@"\);/);
});
