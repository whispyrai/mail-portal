import assert from "node:assert/strict";
import test from "node:test";
import { resolveUnambiguousThreadReference } from "./thread-reference.ts";

test("thread reference resolution follows candidate order and rejects duplicates", () => {
	const rows = [
		{ id: "root", messageId: "raw-root", threadId: "root-thread" },
		{ id: "direct", messageId: "raw-direct", threadId: "direct-thread" },
	];
	assert.equal(
		resolveUnambiguousThreadReference(["raw-root", "raw-direct"], rows),
		null,
	);
	assert.equal(
		resolveUnambiguousThreadReference(["raw-root"], rows),
		"root-thread",
	);
	assert.equal(
		resolveUnambiguousThreadReference(["duplicate"], [
			{ id: "a", messageId: "duplicate", threadId: "thread-a" },
			{ id: "b", messageId: "duplicate", threadId: "thread-b" },
		]),
		null,
	);
});

test("SES wire references can find a bare Sent provider ID without relaxing ordinary IDs", () => {
	const provider = "010b01a1979a54e9-c1438ee3-389c-4857-9b69-092a601a6aac-000000";
	const rows = [{ id: "sent", messageId: provider, threadId: "original" }];
	assert.equal(resolveUnambiguousThreadReference([`${provider}@eu-west-2.amazonses.com`], rows), "original");
	assert.equal(resolveUnambiguousThreadReference([`${provider}@example.org`], rows), null);
	assert.equal(resolveUnambiguousThreadReference([`${provider}@eu-west-2.amazonses.com`], [
		...rows, { id: "duplicate", messageId: provider, threadId: "other" },
	]), null);
});
