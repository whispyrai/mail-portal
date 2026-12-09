import assert from "node:assert/strict";
import test from "node:test";
import { rebindPushSubscription } from "./push-rebind.ts";

test("an existing browser subscription is rebound to the authenticated mailbox user", async () => {
	const payloads: unknown[] = [];
	const result = await rebindPushSubscription(
		{ toJSON: () => ({ endpoint: "https://push.example/device", keys: { p256dh: "public-key", auth: "auth-secret" } }) },
		async (payload) => {
			payloads.push(payload);
		},
	);

	assert.equal(result, "rebound");
	assert.deepEqual(payloads, [
		{
			endpoint: "https://push.example/device",
			keys: { p256dh: "public-key", auth: "auth-secret" },
		},
	]);
});

test("rebind safely skips browsers without an existing subscription", async () => {
	let registered = false;
	const result = await rebindPushSubscription(
		null,
		async () => {
			registered = true;
		},
	);

	assert.equal(result, "skipped");
	assert.equal(registered, false);
});
