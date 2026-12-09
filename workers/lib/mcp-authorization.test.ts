import assert from "node:assert/strict";
import test from "node:test";
import {
	DEFAULT_MCP_SCOPES,
	MCP_SCOPES,
	mcpCredentialSessionVersion,
	mcpCredentialVersionMatches,
} from "./mcp-authorization.ts";

test("OAuth offers email-only access", () => {
	assert.deepEqual(DEFAULT_MCP_SCOPES, ["email.read", "email.send"]);
	assert.deepEqual(MCP_SCOPES, [
		"email.read",
		"email.send",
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
