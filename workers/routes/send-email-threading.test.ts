import assert from "node:assert/strict";
import test from "node:test";
import { Hono } from "hono";
import type { MailboxContext } from "../lib/mailbox.ts";
import { resolveUnambiguousThreadReference } from "../lib/thread-reference.ts";
import { handleSendEmail } from "./send-email.ts";

const mailboxId = "contact@wiserchat.ai";
// The conversation as stored: the customer's enquiry and a teammate's earlier reply.
const stored = [
	{ id: "enquiry", messageId: "enquiry@practice.invalid", threadId: "conversation-1" },
	{ id: "first-reply", messageId: "first-reply@practice.invalid", threadId: "conversation-1" },
];

function sendWith(headers: Record<string, unknown>) {
	const enqueued: Array<{ snapshot: { threadId: string } }> = [];
	const stub = {
		async resolveOutboundReplay() { return { status: "none" as const }; },
		async checkSendRateLimit() { return null; },
		async recordOutboundPromotionIntent() { return true; },
		async queueAttachmentCleanup() {},
		async resolveCanonicalThreadId(ids: string[]) { return resolveUnambiguousThreadReference(ids, stored); },
		async enqueueOutbound(command: { snapshot: { threadId: string }; undoUntil: string }) {
			enqueued.push(command);
			return { delivery: { id: "delivery-1", emailId: "outbox-1", status: "queued", undoUntil: command.undoUntil }, replayed: false, outcome: "enqueued" };
		},
	};
	const app = new Hono<MailboxContext>();
	app.use("*", async (c, next) => {
		c.set("authorizedMailboxId", mailboxId);
		c.set("mailboxStub", stub as never);
		c.set("session", { sub: "user-1", email: "ibrahem@wiserchat.ai", role: "AGENT", mailbox: "ibrahem@wiserchat.ai" });
		await next();
	});
	app.post("/emails", handleSendEmail as never);
	return app
		.request("http://mail.wiserchat.ai/emails", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ to: "mahmoud@example.com", from: mailboxId, subject: "Re: شقة", text: "Body", idempotency_key: "thread-check-1", ...headers }),
		}, { BUCKET: {} })
		.then(async (response) => ({ status: response.status, threadId: enqueued[0]?.snapshot.threadId }));
}

test("a reply that names only the message it answers joins that message's conversation", async () => {
	const sent = await sendWith({ in_reply_to: "first-reply@practice.invalid", references: ["enquiry@practice.invalid", "first-reply@practice.invalid"] });
	assert.equal(sent.status, 202);
	assert.equal(sent.threadId, "conversation-1");
});

test("a reply to a message this mailbox does not hold starts its own conversation", async () => {
	const sent = await sendWith({ in_reply_to: "elsewhere@practice.invalid" });
	assert.equal(sent.status, 202);
	assert.notEqual(sent.threadId, "elsewhere@practice.invalid");
	assert.notEqual(sent.threadId, "conversation-1");
});

test("an explicit conversation id still wins", async () => {
	const sent = await sendWith({ thread_id: "conversation-9", in_reply_to: "first-reply@practice.invalid" });
	assert.equal(sent.threadId, "conversation-9");
});
