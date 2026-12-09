import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (relativePath: string) =>
	readFileSync(new URL(relativePath, import.meta.url), "utf8");

test("the common shell loads the composer only when opened", () => {
	const shell = read("./global/GlobalShell.tsx");
	assert.match(shell, /lazy\(\(\) => import\("~\/components\/ComposeEmail"\)\)/);
	assert.match(shell, /composing && <Suspense[\s\S]*?<ComposeEmail mailboxId=/);
});

test("the composer is reached through exactly one import path", () => {
	const panel = read("./EmailPanel.tsx");
	const compose = read("./ComposeEmail.tsx");

	// A second import site makes the editor's dependencies reachable only through
	// a nested dynamic import, which re-optimizes them into a second React copy
	// at runtime and crashes the editor with an invalid hook call. The thread
	// offers a host node instead, and the one mounted composer portals into it.
	assert.doesNotMatch(panel, /import\("~\/components\/ComposeEmail"\)/);
	assert.doesNotMatch(panel, /import ComposeEmail from/);
	assert.match(panel, /<div id=\{INLINE_COMPOSE_HOST_ID\}[^>]*\/>/);
	assert.match(compose, /createPortal\(/);
	assert.match(
		compose,
		/document\.getElementById\(INLINE_COMPOSE_HOST_ID\)/,
	);
});

test("conversation detail is loaded only after a message is selected", () => {
	const split = read("./MailboxSplitView.tsx");

	assert.match(split, /lazy\(\(\) => import\("~\/components\/EmailPanel"\)\)/);
	assert.doesNotMatch(split, /import EmailPanel from/);
	assert.match(
		split,
		/isPanelOpen && selectedEmailId && \([\s\S]*?<Suspense[\s\S]*?<EmailPanel emailId=\{selectedEmailId\}/,
	);
	assert.match(split, /aria-label="Opening conversation"/);
	assert.match(split, /EmailPanelLoadingFallback onBack=\{closePanel\}/);
	assert.match(split, /EmailPanelLoadError onBack=\{closePanel\}/);
	assert.match(split, /Back to messages/);
});

test("deferred feature failures stay inside a resettable local boundary", () => {
	const boundary = read("./LazyLoadBoundary.tsx");

	assert.match(boundary, /getDerivedStateFromError/);
	assert.match(boundary, /previousProps\.resetKey !== this\.props\.resetKey/);
	assert.match(boundary, /this\.state\.hasError \? this\.props\.fallback/);
});
