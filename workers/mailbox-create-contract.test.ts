import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
const start = source.indexOf('app.post("/api/v1/mailboxes", ');
const handler = source.slice(start, source.indexOf('app.get("/api/v1/mailboxes/:mailboxId"', start));

test("a new mailbox with a password is a person's account; without one it stays Shared", () => {
	const administratorCheck = handler.indexOf("requireMailboxAdministrator(session.sub)");
	const account = handler.indexOf("if (password) {");
	const shared = handler.indexOf("registerSharedMailbox(session.sub, email)");

	assert.notEqual(start, -1);
	assert.ok(administratorCheck !== -1 && administratorCheck < account);
	assert.ok(account < shared, "the account branch returns before a Shared Mailbox is registered");

	const accountBranch = handler.slice(account, shared);
	assert.match(accountBranch, /getUserByEmail\(c\.env, email\)\)\s+return c\.json\(\{ error: "Mailbox already exists" \}, 409\)/);
	assert.match(accountBranch, /hashPassword\(password, c\.env\.JWT_SECRET\)/);
	// Owned on creation: the person signs in at once with the password they were handed.
	assert.match(accountBranch, /provisionAccount\(c\.env, \{[\s\S]*role: "AGENT",[\s\S]*ownershipConfirmedAt: Date\.now\(\)/);
	assert.match(accountBranch, /201\);\s*\}\s*await access\.$/, "the account branch ends by returning");
});
