import assert from "node:assert/strict";
import test from "node:test";
import { mailboxPath, searchPath } from "./mail-path.ts";

test("conversation URLs preserve the real mailbox, folder, and conversation identifiers", () => {
	assert.equal(mailboxPath("team@example.invalid", "inbox", "id/with spaces"), "/mailbox/team%40example.invalid/inbox/id%2Fwith%20spaces");
	assert.equal(mailboxPath("team@example.invalid"), "/mailbox/team%40example.invalid/inbox");
});

test("a submitted search keeps its exact operators and Arabic text in the URL", () => {
	const query = 'from:someone@example.invalid "القاهرة الجديدة"';
	assert.equal(new URL(searchPath(` ${query} `), "https://mail.example.invalid").searchParams.get("q"), query);
});
