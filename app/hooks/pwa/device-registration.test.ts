import assert from "node:assert/strict";
import test from "node:test";
import { registerDevice } from "./device-registration.ts";

const mailboxes = ["me@example.com", "sales@example.com", "seo@example.com"];
const subscription = (json: PushSubscriptionJSON) => ({ toJSON: () => json });

test("the device is registered with every mailbox; the ones that took it and the ones stored as off are named", async () => {
	const reached: string[] = [];
	const answer = await registerDevice(subscription({ endpoint: "https://push.example/1", keys: { p256dh: "p", auth: "a" } }), mailboxes, async (mailboxId, device) => {
		reached.push(`${mailboxId} ${device.endpoint} ${device.keys.p256dh} ${device.keys.auth}`);
		if (mailboxId === "sales@example.com") throw new Error("busy");
		return mailboxId === "seo@example.com" ? "off" : "all";
	});
	assert.deepEqual(reached, mailboxes.map((mailboxId) => `${mailboxId} https://push.example/1 p a`));
	assert.deepEqual(answer, { registered: ["me@example.com", "seo@example.com"], off: ["seo@example.com"] });
});

test("a browser that gives no keys leaves every mailbox unregistered", async () => {
	assert.deepEqual(await registerDevice(subscription({ endpoint: "https://push.example/1" }), mailboxes, async () => assert.fail("nothing to register")), { registered: [], off: [] });
});
