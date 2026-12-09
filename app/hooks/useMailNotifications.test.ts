import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path: string) =>
	readFileSync(new URL(path, import.meta.url), "utf8");

const hook = read("./useMailNotifications.ts");
const background = read("../components/global/ShellBackground.tsx");
const folders = read("../queries/folders.ts");

test("new-mail toasts ride the change feed instead of a second inbox poll", () => {
	assert.doesNotMatch(hook, /refetchInterval/);
	// Both are mounted on the same route, so the feed's invalidation of the
	// emails root is what refreshes the inbox this hook watches.
	assert.match(background, /useMailNotifications\(backgroundMailbox\)/);
	assert.match(background, /useMailFeed\(/);
});
