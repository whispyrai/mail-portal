import assert from "node:assert/strict";
import test from "node:test";
import { fixture } from "./ai/writing-fixture.test.ts";
import { AiSearchInterpreterAccessRevokedError, runAiSearchInterpreter } from "./ai-search-interpreter-runtime.ts";

const output = { status: "ready", filters: { terms: ["proposal"], folders: ["inbox"] } };
const catalog = { folders: [{ id: "inbox", name: "Inbox" }] };
const input = { actorUserId: "writer", mailboxId: "team@example.com",
	request: { intent: "find the proposal in Inbox", timezone: "Africa/Cairo" } };

function harness(outputs: unknown[]) {
	const f = fixture(outputs);
	let permitted = true, current = catalog;
	const runtime = {
		env: f.env, model: "@cf/meta/llama-4-scout-17b-16e-instruct", now: () => Date.parse("2026-07-12T10:00:00.000Z"),
		canAccess: async () => permitted, readCatalog: async () => current,
	};
	return { ...f, runtime, revoke: () => { permitted = false; }, changeCatalog: () => { current = { folders: [{ id: "archive", name: "Archive" }] }; } };
}

test("search interpretation uses the shared private cache and one paid call per writer", async () => {
	const f = harness([output, output]);
	const generated = await runAiSearchInterpreter(f.runtime, input);
	assert.equal(generated.state, "generated");
	assert.equal((await runAiSearchInterpreter(f.runtime, input)).state, "cached");
	assert.equal(f.calls(), 1);
	assert.equal((await runAiSearchInterpreter(f.runtime, { ...input, actorUserId: "other" })).state, "generated");
	assert.equal(f.calls(), 2);
});

test("search denies access before reading a catalog or paying for inference", async () => {
	const f = harness([]);
	f.revoke();
	f.runtime.readCatalog = async () => { throw new Error("Read after revocation"); };
	await assert.rejects(runAiSearchInterpreter(f.runtime, input), AiSearchInterpreterAccessRevokedError);
	assert.equal(f.calls(), 0);
});

test("a catalog change during inference returns stale and discards the output", async () => {
	const f = harness([output]);
	const provider = f.env.AI.run;
	f.env.AI.run = (async (...args: Parameters<typeof provider>) => {
		const value = await provider(...args);
		f.changeCatalog();
		return value;
	}) as typeof provider;
	assert.deepEqual(await runAiSearchInterpreter(f.runtime, input), { state: "stale" });
	assert.equal(f.database.prepare("SELECT count(*) AS n FROM ai_response_cache").get()?.n, 0);
});

test("live revocation during inference hides the result and leaves no cache entry", async () => {
	const f = harness([output]);
	const provider = f.env.AI.run;
	f.env.AI.run = (async (...args: Parameters<typeof provider>) => {
		const value = await provider(...args);
		f.revoke();
		return value;
	}) as typeof provider;
	await assert.rejects(runAiSearchInterpreter(f.runtime, input), AiSearchInterpreterAccessRevokedError);
	assert.equal(f.database.prepare("SELECT count(*) AS n FROM ai_response_cache").get()?.n, 0);
});

test("identical searches join one inference and malformed output uses the retry model", async () => {
	const f = harness(["wrong", output]);
	const results = await Promise.all([runAiSearchInterpreter(f.runtime, input), runAiSearchInterpreter(f.runtime, input)]);
	assert.ok(results.every(({ state }) => state === "generated" || state === "cached"));
	assert.equal(f.calls(), 2);
});

test("search computes relative dates and removes a mailbox folder the person never requested", async () => {
	const f = harness([{ status: "ready", filters: { filename: [".pdf"], folders: ["inbox"], hasAttachment: true,
		after: "2026-03-01", before: "2026-04-01" } }]);
	const value = await runAiSearchInterpreter(f.runtime, { ...input, request: { ...input.request, intent: "find PDF attachments from last month" } });
	assert.equal(value.state, "generated");
	if (value.state !== "generated") return;
	assert.deepEqual(value.filters.folders, []);
	assert.equal(value.filters.after, "2026-06-01");
	assert.equal(value.filters.before, "2026-07-01");
});
