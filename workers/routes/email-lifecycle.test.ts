import assert from "node:assert/strict";
import test from "node:test";
import { Hono } from "hono";
import type { MailboxContext } from "../lib/mailbox.ts";
import { handleDiscardDraft } from "./email-lifecycle.ts";

const mailboxId = "hello@wiserchat.ai";

function testApp(
	discardResult:
		| { status: "discarded" }
		| { status: "not_draft" }
		| { status: "version_conflict"; currentVersion: number }
		| null,
) {
	const stub = {
		async discardDraft(id: string, expectedVersion: number, actor: unknown) {
			assert.equal(id, "email-1");
			assert.equal(expectedVersion, 7);
			assert.deepEqual(actor, { kind: "user", id: "user-1" });
			return discardResult;
		},
	};
	const env = {};

	const app = new Hono<MailboxContext>();
	app.use("*", async (c, next) => {
		c.set("mailboxStub", stub as never);
		c.set("session", {
			sub: "user-1",
			email: "hesham@wiserchat.ai",
			role: "ADMIN",
			mailbox: "hesham@wiserchat.ai",
		});
		await next();
	});
	app.delete(
		"/api/v1/mailboxes/:mailboxId/drafts/:id",
		handleDiscardDraft,
	);

	return { app, env };
}

test("discarding a draft trusts the Durable Object's atomic cleanup ownership", async () => {
	const { app, env } = testApp({ status: "discarded" });

	const response = await app.request(
		`http://mail.wiserchat.ai/api/v1/mailboxes/${mailboxId}/drafts/email-1`,
		{
			method: "DELETE",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ draft_version: 7 }),
		},
		env as never,
	);

	assert.equal(response.status, 200);
	assert.deepEqual(await response.json(), { status: "discarded" });
});

test("discarding a non-draft is rejected without deleting attachment objects", async () => {
	const { app, env } = testApp({ status: "not_draft" });

	const response = await app.request(
		`http://mail.wiserchat.ai/api/v1/mailboxes/${mailboxId}/drafts/email-1`,
		{
			method: "DELETE",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ draft_version: 7 }),
		},
		env as never,
	);

	assert.equal(response.status, 409);
	assert.deepEqual(await response.json(), { error: "Email is not a draft" });
});

test("discarding a stale shared draft revision preserves the newer draft", async () => {
	const { app, env } = testApp({ status: "version_conflict", currentVersion: 8 });
	const response = await app.request(
		`http://mail.wiserchat.ai/api/v1/mailboxes/${mailboxId}/drafts/email-1`,
		{
			method: "DELETE",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ draft_version: 7 }),
		},
		env as never,
	);

	assert.equal(response.status, 409);
	assert.deepEqual(await response.json(), {
		error: "Draft changed in another session. Reload it before discarding.",
		code: "draft_version_conflict",
		currentVersion: 8,
	});
});

test("discard route requires no R2 binding or route-level cleanup", async () => {
	const { app, env } = testApp({ status: "discarded" });
	const response = await app.request(
		`http://mail.wiserchat.ai/api/v1/mailboxes/${mailboxId}/drafts/email-1`,
		{
			method: "DELETE",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ draft_version: 7 }),
		},
		env as never,
	);
	assert.equal(response.status, 200);
	assert.deepEqual(await response.json(), { status: "discarded" });
});
