import assert from "node:assert/strict";
import test from "node:test";
import api from "./api.ts";

test("creating a mailbox sends the password that becomes its sign-in", async () => {
	const bodies: unknown[] = [];
	const originalFetch = globalThis.fetch;
	globalThis.fetch = async (_input, init) => {
		bodies.push(JSON.parse(String(init?.body)));
		return Response.json({ id: "kareem@example.com" }, { status: 201 });
	};
	try {
		await api.createMailbox("kareem@example.com", "Kareem Hatem", "handed-over");
		await api.createMailbox("hello@example.com", "Hello");
	} finally {
		globalThis.fetch = originalFetch;
	}
	assert.deepEqual(bodies, [
		{ email: "kareem@example.com", name: "Kareem Hatem", password: "handed-over" },
		{ email: "hello@example.com", name: "Hello" },
	]);
});
