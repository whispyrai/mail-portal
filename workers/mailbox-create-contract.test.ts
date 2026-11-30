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
	assert.match(accountBranch, /provisionAccount\(c\.env, \{[\s\S]*role: administrator \? "ADMIN" : "AGENT",[\s\S]*ownershipConfirmedAt: Date\.now\(\)/);
	assert.match(accountBranch, /201\);\s*\}\s*await access\.$/, "the account branch ends by returning");
});

function route(opening: string): string {
	const from = source.indexOf(opening);
	assert.notEqual(from, -1, opening);
	return source.slice(from, source.indexOf("\n});", from));
}

test("deactivating a person's mailbox deactivates their sign-in, never the administrator's own", () => {
	const handler = route('app.delete("/api/v1/mailboxes/:mailboxId"');
	const self = handler.indexOf("if (ownerId === session.sub)");
	const account = handler.indexOf("accountLifecycle(c.env).deactivate(ownerId)");
	const shared = handler.indexOf("deactivateMailbox(session.sub, mailboxId)");

	assert.ok(self !== -1 && self < account, "the own-mailbox refusal comes first");
	assert.match(handler.slice(self, account), /409/);
	assert.match(handler.slice(account, shared), /^[^;]*;\s*else await mailboxAccess\(c\.env\)\.$/);
	assert.match(handler.slice(shared), /requireAgentConnectionReconciliation\(c\.env, \{\s*mailboxId,\s*scope: "MAILBOX"/);
});

test("an administrator sets the password of the sign-in behind a Personal Mailbox", () => {
	const handler = route('app.post("/api/v1/mailboxes/:mailboxId/password"');

	assert.match(handler, /session\.role !== "ADMIN"[\s\S]*403/);
	assert.match(handler, /if \(!ownerId\)\s+return c\.json\([^)]*404\)/);
	assert.match(handler, /hashPassword\(password, c\.env\.JWT_SECRET\)/);
	assert.match(handler, /setUserPassword\(c\.env, ownerId, hash, salt\)/);
	assert.match(
		source,
		/async function personalMailboxOwner[\s\S]*?listManagedMailboxes\(adminUserId\)[\s\S]*?type === "PERSONAL" \? mailbox\.owner_user_id : null/,
	);
});
