import assert from "node:assert/strict";
import test from "node:test";
import { fixture } from "./ai/writing-fixture.test.ts";
import { RelationshipBriefAccessRevokedError, runRelationshipBrief, type RelationshipBriefRuntimeDependencies } from "./relationship-brief-runtime.ts";

const claim = { text: "The project brief is attached.", messageIds: ["1"] };
const answer = { topics: [claim], openQuestions: [], commitments: [], importantConversations: [],
	suggestedNextStep: { ...claim, requiresHumanReview: true }, requiresHumanReview: true };
const input = { actorUserId: "writer", mailboxId: "team@example.com", personId: "contact", refresh: false };

function harness(outputs: unknown[]) {
	const f = fixture(outputs);
	let permitted = true;
	const message = { id: "1", conversationId: "x", folderId: "inbox", direction: "received" as const, role: "from" as const,
		sentAt: "2026-07-12T10:00:00.000Z", subject: "Project brief", text: claim.text };
	const projection = { state: "ready" as const, person: { id: "contact", address: "client@example.com", displayName: "Client" }, messages: [message] };
	const runtime: RelationshipBriefRuntimeDependencies = {
		env: f.env, model: "@cf/meta/llama-4-scout-17b-16e-instruct",
		canAccess: async () => permitted, readProjection: async () => projection,
	};
	return { ...f, runtime, message, revoke: () => { permitted = false; } };
}

test("relationship briefs use the shared cache and refresh, with scope isolated by actor", async () => {
	const f = harness([answer, answer, answer]);
	const first = await runRelationshipBrief(f.runtime, input);
	assert.equal(first.state, "generated");
	assert.equal((await runRelationshipBrief(f.runtime, input)).state, "cached");
	assert.equal((await runRelationshipBrief(f.runtime, { ...input, refresh: true })).state, "generated");
	assert.equal((await runRelationshipBrief(f.runtime, { ...input, actorUserId: "other" })).state, "generated");
	assert.equal(f.calls(), 3);
});

test("inference paid for an old People snapshot never shows or caches that result", async () => {
	const f = harness([answer]);
	const provider = f.env.AI.run;
	f.env.AI.run = (async (...args: Parameters<typeof provider>) => {
		const value = await provider(...args);
		f.message.text = "We withdrew the project brief.";
		return value;
	}) as typeof provider;
	assert.equal((await runRelationshipBrief(f.runtime, input)).state, "stale");
	assert.equal(f.database.prepare("SELECT count(*) AS n FROM ai_response_cache").get()?.n, 0);
});

test("revoked access stops before reading People evidence or initiating inference", async () => {
	const f = harness([]);
	f.revoke();
	f.runtime.readProjection = async () => { throw new Error("Read after revocation"); };
	await assert.rejects(runRelationshipBrief(f.runtime, input), RelationshipBriefAccessRevokedError);
	assert.equal(f.calls(), 0);
});

test("building or missing People evidence incurs no inference", async () => {
	const f = harness([]);
	f.runtime.readProjection = async () => ({ state: "building", retryAfterMs: 200, processedMessages: 13 });
	assert.deepEqual(await runRelationshipBrief(f.runtime, input), { state: "preparing", retryAfterMs: 200 });
	f.runtime.readProjection = async () => ({ state: "not_found" });
	assert.deepEqual(await runRelationshipBrief(f.runtime, input), { state: "unavailable" });
	assert.equal(f.calls(), 0);
});
