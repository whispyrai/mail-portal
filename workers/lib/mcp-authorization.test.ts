import assert from "node:assert/strict";
import test from "node:test";
import {
	DEFAULT_MCP_SCOPES,
	MCP_SCOPES,
	hasQuizScope,
	mcpCredentialSessionVersion,
	mcpCredentialVersionMatches,
} from "./mcp-authorization.ts";

test("OAuth defaults to email scopes and supports explicitly requested quiz scopes", () => {
	assert.deepEqual(DEFAULT_MCP_SCOPES, ["email.read", "email.send"]);
	assert.deepEqual(MCP_SCOPES, [
		"email.read",
		"email.send",
		"quiz.read",
		"quiz.write",
	]);
});

test("MCP credentials are revoked when the user's credential generation changes", () => {
	assert.equal(
		mcpCredentialVersionMatches(
			{ sessionVersion: 2 },
			{ session_version: 2 },
		),
		true,
	);
	assert.equal(
		mcpCredentialVersionMatches(
			{ sessionVersion: 1 },
			{ session_version: 2 },
		),
		false,
	);
	assert.equal(
		mcpCredentialVersionMatches({}, { session_version: 1 }),
		true,
	);
});

test("legacy MCP grants bind to credential generation one", () => {
	assert.equal(mcpCredentialSessionVersion({}), 1);
	assert.equal(mcpCredentialSessionVersion({ sessionVersion: 4 }), 4);
});

test("MCP quiz scopes require the Whispyr feature and a live active admin on the current credential generation", async () => {
	const identity = { userId: "person", scopes: ["quiz.read", "quiz.write"], sessionVersion: 3 };
	const admin = { role: "ADMIN", is_active: 1, session_version: 3 } as const;
	for (const scope of ["quiz.read", "quiz.write"] as const) {
		assert.equal(await hasQuizScope(true, identity, scope, async () => admin), true);
		assert.equal(await hasQuizScope(false, identity, scope, async () => admin), false);
		assert.equal(await hasQuizScope(true, identity, scope, async () => ({ ...admin, role: "AGENT" })), false);
		assert.equal(await hasQuizScope(true, identity, scope, async () => ({ ...admin, is_active: 0 })), false);
		assert.equal(await hasQuizScope(true, identity, scope, async () => ({ ...admin, session_version: 4 })), false);
		assert.equal(await hasQuizScope(true, { ...identity, scopes: ["email.read"] }, scope, async () => admin), false);
	}
});
