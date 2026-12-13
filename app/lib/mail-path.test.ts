import assert from "node:assert/strict";
import test from "node:test";
import { mailboxInView, mailboxPath, searchPath } from "./mail-path.ts";

test("conversation URLs preserve the real mailbox, folder, and conversation identifiers", () => {
	assert.equal(mailboxPath("team@example.invalid", "inbox", "id/with spaces"), "/inbox/team%40example.invalid/inbox/id%2Fwith%20spaces");
	assert.equal(mailboxPath("team@example.invalid"), "/inbox?mailbox=team%40example.invalid");
	// Every list's link segment is its name on screen.
	assert.equal(mailboxPath("team@example.invalid", "archive"), "/done?mailbox=team%40example.invalid");
	assert.equal(mailboxPath("team@example.invalid", "archive", "c1"), "/done/team%40example.invalid/archive/c1");
	assert.equal(mailboxPath("team@example.invalid", "draft", "d1"), "/drafts/team%40example.invalid/draft/d1");
	assert.equal(mailboxPath("team@example.invalid", "spam"), "/junk?mailbox=team%40example.invalid");
});

test("a submitted search keeps its exact operators and Arabic text in the URL", () => {
	const query = 'from:someone@example.invalid "القاهرة الجديدة"';
	assert.equal(new URL(searchPath(` ${query} `), "https://mail.example.invalid").searchParams.get("q"), query);
});

test("a search started inside one mailbox stays in that mailbox", () => {
	const scope = (path: string, mailbox?: string) => {
		const url = new URL(path, "https://mail.example.invalid");
		return mailboxInView(url.pathname, url.searchParams, mailbox);
	};
	assert.equal(scope("/inbox?mailbox=hello%40example.invalid"), "hello@example.invalid");
	assert.equal(scope("/inbox/hello%40example.invalid/inbox/c1?mailbox=hello%40example.invalid"), "hello@example.invalid");
	assert.equal(scope("/sent?mailbox=hello%40example.invalid"), "hello@example.invalid");
	assert.equal(scope("/search?q=pdf&mailbox=hello%40example.invalid"), "hello@example.invalid");
	// A conversation opened from the one Inbox names its mailbox in the path, but the Inbox itself was not narrowed.
	assert.equal(scope("/inbox/hello%40example.invalid/inbox/c1", "hello@example.invalid"), null);
	assert.equal(scope("/inbox"), null);
	assert.equal(new URL(searchPath("invoice", "hello@example.invalid"), "https://mail.example.invalid").searchParams.get("mailbox"), "hello@example.invalid");
	assert.equal(new URL(searchPath("invoice", null), "https://mail.example.invalid").searchParams.has("mailbox"), false);
});
