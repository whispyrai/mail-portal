import assert from "node:assert/strict";
import test from "node:test";
import api from "./api.ts";

async function recordRequests(run: () => Promise<unknown>) {
	const requests: unknown[] = [];
	const originalFetch = globalThis.fetch;
	globalThis.fetch = async (input, init) => {
		requests.push([init?.method, String(input), JSON.parse(String(init?.body))]);
		return new Response(null, { status: 204 });
	};
	try {
		await run();
	} finally {
		globalThis.fetch = originalFetch;
	}
	return requests;
}

test("creating a mailbox sends the password that becomes its sign-in", async () => {
	const requests = await recordRequests(async () => {
		await api.createMailbox("kareem@example.com", "Kareem Hatem", "handed-over", true);
		await api.createMailbox("hello@example.com", "Hello");
	});
	assert.deepEqual(requests, [
		[
			"POST",
			"/api/v1/mailboxes",
			{ email: "kareem@example.com", name: "Kareem Hatem", password: "handed-over", administrator: true },
		],
		["POST", "/api/v1/mailboxes", { email: "hello@example.com", name: "Hello" }],
	]);
});

test("setting a mailbox password posts it to that mailbox", async () => {
	const requests = await recordRequests(() =>
		api.setMailboxPassword("kareem@example.com", "replacement"),
	);
	assert.deepEqual(requests, [
		["POST", "/api/v1/mailboxes/kareem@example.com/password", { password: "replacement" }],
	]);
});
