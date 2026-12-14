import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const list = read("../routes/list.tsx");
const search = read("../routes/search-results.tsx");

const row = read("./EmailRow.tsx");
const split = read("./MailboxSplitView.tsx");
const keyboard = read("./MailShortcutGuide.tsx");
const outbox = read("./OutboundDeliveryActions.tsx");
const compose = read("./ComposeEmail.tsx");
const composeSurface = read("../lib/compose-surface.ts");
const attachments = read("./ComposeAttachments.tsx");
const editor = read("./RichTextEditor.tsx");
const css = read("../index.css");


test("every conversation surface exposes its rows as a named list", () => {
	for (const [surface, source] of [
		["folder list", list],
		["search results", search],
	] as const) {
		assert.match(source, /role="list"/, `${surface} needs list semantics`);
		assert.match(source, /<(CrossMailboxRow|EmailRow)/, `${surface} must use the shared row`);
	}
});


test("split view and shortcut guide expose named bounded regions", () => {
	assert.match(split, /aria-label="Message list"/);
	assert.match(split, /aria-label="Conversation"/);
	assert.match(split, /min-h-0/);
	assert.match(keyboard, /max-h-\[calc\(100%-1rem\)\]/);
	assert.match(keyboard, /overflow-y-auto/);
	assert.match(keyboard, /<Dialog\.Close[\s\S]*aria-label="Close keyboard shortcuts"/);
});

test("outbox and composer expose live errors, touch targets, and named editors", () => {
	assert.match(outbox, /role="status"/);
	assert.match(compose, /role="alert"/);
	assert.match(compose, /aria-live="polite"/);
	assert.match(compose, /className=\{COMPOSE_WINDOW\}/);
	assert.match(composeSurface, /COMPOSE_WINDOW = "[^"]*100dvh/);
	assert.match(attachments, /aria-label="Choose files to attach"/);
	assert.match(attachments, /motion-reduce:animate-none/);
	assert.match(editor, /"aria-label": "Message body"/);
	assert.match(editor, /role="toolbar"/);
});

test("global reduced-motion fallback disables nonessential movement", () => {
	assert.match(css, /prefers-reduced-motion:\s*reduce/);
	assert.match(css, /scroll-behavior:\s*auto/);
});
