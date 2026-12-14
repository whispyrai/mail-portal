import assert from "node:assert/strict";
import test from "node:test";
import { canonicalPath, conversationPath, listOfFolder, listPath, messagePath, scopeOf, searchPath } from "./mail-path.ts";

test("conversation URLs keep the real mailbox and conversation identifiers, and the list's scope", () => {
	assert.equal(conversationPath("inbox", "team@example.invalid", "id/with spaces"), "/inbox/team%40example.invalid/id%2Fwith%20spaces");
	assert.equal(conversationPath("done", "team@example.invalid", "c1", { mailbox: "team@example.invalid" }), "/done/team%40example.invalid/c1?mailbox=team%40example.invalid");
	assert.equal(listPath("inbox", "team@example.invalid"), "/inbox?mailbox=team%40example.invalid");
	assert.equal(listPath("junk"), "/junk");
	assert.equal(messagePath("team@example.invalid", "e1"), "/mailbox/team%40example.invalid/open/e1");
});

test("a message opens in its list: a place is its own list, a draft opens in Drafts and a send on its way in Sent", () => {
	assert.deepEqual(["inbox", "later", "done", "junk", "trash", "sent", "draft", "outbox"].map(listOfFolder), ["inbox", "later", "done", "junk", "trash", "sent", "drafts", "sent"]);
});

test("a submitted search keeps its exact operators and Arabic text in the URL", () => {
	const query = 'from:someone@example.invalid "القاهرة الجديدة"';
	assert.equal(new URL(searchPath(` ${query} `), "https://mail.example.invalid").searchParams.get("q"), query);
});

test("a search started inside one mailbox stays in that mailbox, and an open conversation does not narrow its list", () => {
	assert.equal(scopeOf(new URL(searchPath("invoice", "hello@example.invalid"), "https://mail.example.invalid").search), "hello@example.invalid");
	assert.equal(scopeOf(new URL(searchPath("invoice", null), "https://mail.example.invalid").search), null);
	assert.equal(scopeOf(new URL(conversationPath("inbox", "hello@example.invalid", "c1"), "https://mail.example.invalid").search), null);
});

test("old links land on today's form in one step", () => {
	assert.equal(canonicalPath("/mailbox/hello%40example.invalid/emails/inbox", "?email=e1"), "/mailbox/hello%40example.invalid/open/e1");
	assert.equal(canonicalPath("/inbox/hello%40example.invalid/inbox/c1", "?sel=t1"), "/inbox/hello%40example.invalid/c1?sel=t1");
	assert.equal(canonicalPath("/inbox", ""), null);
});

test("quiz links have one current path, including legacy take and result links", () => {
	assert.equal(canonicalPath("/quizzes/weekly/take"), "/quizzes/weekly");
	assert.equal(canonicalPath("/quizzes/weekly/result"), "/quizzes/weekly");
	assert.equal(canonicalPath("/team/quizzes"), null);
	assert.equal(canonicalPath("/team/quizzes/weekly/person"), null);
});
