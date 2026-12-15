import assert from "node:assert/strict";
import test from "node:test";
import { Hono } from "hono";
import type { MailboxContext } from "../lib/mailbox.ts";
import { handleCancelOperation, handleRetryOperation } from "./operations.ts";

const base = "/api/v1/mailboxes/team@example.com/operations";
/** A send's operation: its id is its delivery's. */
const operation = { id: "delivery-1", kind: "send" };

function appWithStub(stub: Record<string, unknown>) {
	const app = new Hono<MailboxContext>();
	app.use("*", async (c, next) => {
		c.set("mailboxStub", { getOperation: async () => operation, ...stub } as never);
		c.set("session", {
			sub: "user-1",
			email: "user@example.com",
			role: "MEMBER",
			mailbox: "user@example.com",
		});
		await next();
	});
	app.post(`${base}/:operationId/cancel`, handleCancelOperation);
	app.post(`${base}/:operationId/retry`, handleRetryOperation);
	return app;
}

test("cancel attributes the user and returns the resulting state", async () => {
	const app = appWithStub({
		async cancelOutboundDelivery(id: string, actor: unknown) {
			assert.equal(id, "delivery-1");
			assert.deepEqual(actor, { kind: "user", id: "user-1" });
			return {
				delivery: { id, status: "cancelled" },
				recoveredDraftId: "draft_recovered_snapshot-1",
			};
		},
		async teammateReplyCopy() {
			return null;
		},
	});
	const response = await app.request(`http://local${base}/delivery-1/cancel`, {
		method: "POST",
	});
	assert.equal(response.status, 200);
	assert.deepEqual(await response.json(), {
		delivery: { id: "delivery-1", status: "cancelled" },
		recoveredDraftId: "draft_recovered_snapshot-1",
		operation,
	});
});

test("unknown retry requires an explicit duplicate-risk acknowledgement", async () => {
	const app = appWithStub({
		async retryOutboundDelivery() {
			const error = new Error(
				"Retrying unknown delivery delivery-1 requires duplicate-risk acknowledgement",
			);
			error.name = "DuplicateRiskAcknowledgementRequiredError";
			throw error;
		},
	});
	const response = await app.request(`http://local${base}/delivery-1/retry`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ acknowledgeDuplicateRisk: false }),
	});
	assert.equal(response.status, 409);
	assert.deepEqual(await response.json(), {
		error:
			"This delivery may already have been accepted. Confirm the duplicate-send risk before retrying.",
		code: "duplicate_risk_acknowledgement_required",
	});
});

test("acknowledged unknown retry is attributed and queued", async () => {
	const app = appWithStub({
		async retryOutboundDelivery(
			id: string,
			actor: unknown,
			acknowledged: boolean,
		) {
			assert.equal(id, "delivery-1");
			assert.deepEqual(actor, { kind: "user", id: "user-1" });
			assert.equal(acknowledged, true);
			return { delivery: { id, status: "queued" } };
		},
	});
	const response = await app.request(`http://local${base}/delivery-1/retry`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ acknowledgeDuplicateRisk: true }),
	});
	assert.equal(response.status, 200);
	assert.deepEqual(await response.json(), {
		delivery: { id: "delivery-1", status: "queued" },
		operation,
	});
});
