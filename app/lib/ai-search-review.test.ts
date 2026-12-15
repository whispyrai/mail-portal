import assert from "node:assert/strict";
import test from "node:test";
import {
	searchFilterSummary,
	validateAiSearchReview,
} from "./ai-search-review.ts";

test("AI search review exposes AND families and OR values from the canonical query", () => {
	const summary = searchFilterSummary(
		'renewal "signed proposal" from:alice from:bob in:inbox in:archive is:unread after:2026-07-01',
	);
	assert.deepEqual(summary, [
		{ label: "Contains all", values: ["renewal", '“signed proposal”'], mode: "all" },
		{ label: "From", values: ["alice", "bob"], mode: "any" },
		{ label: "Folder", values: ["inbox", "archive"], mode: "any" },
		{ label: "State", values: ["Unread"], mode: "all" },
		{ label: "After", values: ["2026-07-01"], mode: "all" },
	]);
});

test("AI search review rejects invalid grammar and empty review", () => {
	assert.deepEqual(validateAiSearchReview("is:read is:unread"), {
		ok: false,
		error: "Search cannot be both read and unread",
	});
	assert.deepEqual(validateAiSearchReview(""), {
		ok: false,
		error: "Enter a search query.",
	});
	assert.deepEqual(validateAiSearchReview("invoice\u202Efdp.exe"), {
		ok: false,
		error: "Search contains hidden directional or control characters.",
	});
});
