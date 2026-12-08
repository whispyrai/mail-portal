import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const appSource = readFileSync(new URL("../app.ts", import.meta.url), "utf8");
const mcpSource = readFileSync(new URL("../mcp/index.ts", import.meta.url), "utf8");

test("protected HTTP reads revalidate the signed-in credential generation", () => {
	assert.match(appSource, /resolveLiveSessionUser/);
	assert.match(appSource, /phase:\s*"after_response"/);
	assert.match(appSource, /replaceWithPrivateResponse/);
	assert.match(appSource, /c\.req\.method !== "GET" && c\.req\.method !== "HEAD"/);

});

test("MCP wraps every mail-content read with post-read authorization", () => {
	assert.match(
		mcpSource,
		/runMailboxRead[\s\S]{0,800}runLiveAuthorizedRead/,
	);
	assert.match(
		mcpSource,
		/listExactLiveMailboxes[\s\S]{0,500}listedMailboxIds/,
	);
	for (const call of [
		"toolListEmails",
		"toolGetEmail",
		"toolGetThread",
		"toolSearchEmails",
	]) {
		assert.match(
			mcpSource,
			new RegExp(`runMailboxRead\\([\\s\\S]{0,500}${call}`),
			call,
		);
	}
	for (const call of ["toolDraftReply", "toolDraftEmail", "toolUpdateDraft"]) {
		assert.match(
			mcpSource,
			new RegExp(`runMailboxMutation\\([\\s\\S]{0,500}${call}`),
			call,
		);
	}
	for (const call of [
		"listQuizzes",
		"listResults",
		"getAttemptById",
		"getQuestion",
	]) {
		assert.match(
			mcpSource,
			new RegExp(`runQuizRead\\([\\s\\S]{0,800}${call}`),
			call,
		);
	}
});
