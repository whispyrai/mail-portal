import assert from "node:assert/strict";
import test from "node:test";
import { rankMailboxSearchPage } from "./semantic-unified-search.ts";

const mailboxId = "team@example.com";
const hit = (messageId: string) => ({ mailboxId, messageId });

test("filters still enrich the second lexical page without admitting non-matches", async () => {
	const search = {
		async searchEmails() { return [{ id: "page-two", thread_id: "thread-two" }]; },
		async searchIdentities() { return ["one", "two"]; },
		async messageIdentities(ids: string[]) { return ids.map((id) => ({ id, identity: `id:${id}` })); },
		async getEmail(id: string) { return { id, thread_id: "thread-two" }; },
	};
	const result = await rankMailboxSearchPage(search, { has_attachment: true }, { mailboxId, page: 2, limit: 1 },
		async () => [hit("not-a-match"), hit("page-two")]);
	assert.equal(result.totalCount, 2);
	assert.deepEqual(result.results.map((r) => r.semantic?.messageId), ["page-two"]);
});

test("semantic-only results have a count and can be paged without stale hits", async () => {
	const search = {
		async searchEmails() { return []; },
		async searchIdentities() { return []; },
		async messageIdentities(ids: string[]) { return ids.map((id) => ({ id, identity: `id:${id}` })); },
		async getEmail(id: string) { return id === "removed" ? null : { id }; },
	};
	const result = await rankMailboxSearchPage(search, {}, { mailboxId, page: 2, limit: 1 },
		async () => [hit("first"), hit("removed"), hit("second")]);
	assert.equal(result.totalCount, 2);
	assert.equal(result.identities.length, 2, "each meaning-only hit carries its identity");
	assert.deepEqual(result.results.map((r) => r.semantic?.messageId), ["second"]);
});
