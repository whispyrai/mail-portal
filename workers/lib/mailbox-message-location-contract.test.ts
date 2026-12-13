import assert from "node:assert/strict";
import test from "node:test";
import {
	MailboxMessageLocationContractError,
	validateMailboxMessageLocation,
} from "../../shared/mailbox-message-location.ts";

test("Message location accepts only the exact content-free coordinate", () => {
	assert.deepEqual(validateMailboxMessageLocation({
		emailId: "message-1",
		folderId: "archive",
		conversationId: "thread-1",
	}, "message-1"), {
		emailId: "message-1",
		folderId: "archive",
		conversationId: "thread-1",
	});
	for (const value of [
		{ emailId: "other", folderId: "inbox", conversationId: "thread-1" },
		{ emailId: "message-1", folderId: "inbox" },
		{ emailId: "message-1", folderId: "inbox", conversationId: "thread-1", subject: "secret" },
		{ emailId: "message-1", folderId: "inbox\u202e", conversationId: "thread-1" },
	]) assert.throws(
		() => validateMailboxMessageLocation(value, "message-1"),
		MailboxMessageLocationContractError,
	);
});
