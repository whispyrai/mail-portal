import assert from "node:assert/strict";
import { test } from "node:test";
import { newestReplyAllMessage, replyAllRecipientCount } from "./reply-all-message.ts";

const mailbox = "team@example.com";

test("reply all chooses the newest complete recipient list, not the last private delivery", () => {
	const old = { sender: "maya@example.net", recipient: mailbox, cc: "pat@example.net" };
	const latestAll = { sender: "pat@example.net", recipient: mailbox, cc: "maya@example.net, maya@example.net" };
	const last = { sender: mailbox, recipient: "maya@example.net" };
	assert.equal(replyAllRecipientCount(latestAll, mailbox), 2);
	assert.equal(newestReplyAllMessage([old, latestAll, last], mailbox), latestAll);
});
