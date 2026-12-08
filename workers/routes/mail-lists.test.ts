import assert from "node:assert/strict";
import test from "node:test";
import { Hono } from "hono";
import { mailListRoutes } from "./mail-lists.ts";

function app(failure: unknown) {
	const root = new Hono();
	root.use("*", async (c, next) => {
		c.set("mailboxStub" as never, { getDeliveryFailure: async () => failure } as never);
		await next();
	});
	root.route("/", mailListRoutes);
	return root;
}

const path = "https://mail.example/api/v1/mailboxes/team%40example.com/emails/message-1/delivery-failure";

test("a message that did not fail answers 200 with no failure", async () => {
	const response = await app(null).request(path);
	assert.equal(response.status, 200);
	assert.deepEqual(await response.json(), { failure: null });
});

test("a failed message answers with its failure", async () => {
	const failure = { emailId: "message-1", status: "bounced" };
	const response = await app(failure).request(path);
	assert.equal(response.status, 200);
	assert.deepEqual(await response.json(), { failure });
});
