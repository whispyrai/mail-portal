import assert from "node:assert/strict";
import test from "node:test";
import { isSemanticSearchEnabled } from "./features.ts";

test("semantic search is opt-in per environment", () => {
	assert.equal(isSemanticSearchEnabled(undefined, "whispyr"), false);
	assert.equal(isSemanticSearchEnabled([], "wiser"), false);
	assert.equal(isSemanticSearchEnabled(["semantic_search"], "wiser"), true);
});
