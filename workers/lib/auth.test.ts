import assert from "node:assert/strict";
import test from "node:test";
import {
	SESSION_TTL_SECONDS,
	safeReturnTo,
	sessionMatchesUserVersion,
	shouldRenewSession,
	signSession,
	verifySession,
} from "./auth.ts";

test("signed sessions carry the credential version used to revoke them", async () => {
	const token = await signSession(
		{
			sub: "usr_member",
			email: "member@wiserchat.ai",
			role: "AGENT",
			mailbox: "member@wiserchat.ai",
			sessionVersion: 3,
		},
		"test-secret",
	);

	assert.equal((await verifySession(token, "test-secret"))?.sessionVersion, 3);
});

test("a password reset revokes old sessions while preserving pre-migration version-one sessions", () => {
	assert.equal(
		sessionMatchesUserVersion({ sessionVersion: 1 }, { session_version: 2 }),
		false,
	);
	assert.equal(
		sessionMatchesUserVersion({}, { session_version: 1 }),
		true,
	);
	assert.equal(
		sessionMatchesUserVersion({}, { session_version: 2 }),
		false,
	);
});

test("sign-in returns to the page that was asked for, such as a notification's message", () => {
	assert.equal(
		safeReturnTo("/mailbox/sales%40whispyrcrm.com/open/msg_1"),
		"/mailbox/sales%40whispyrcrm.com/open/msg_1",
	);
	assert.equal(
		safeReturnTo("/authorize?client_id=abc&state=xyz"),
		"/authorize?client_id=abc&state=xyz",
	);
});

test("sign-in never returns to another site, an auth page or an API route", () => {
	for (const target of [
		"https://evil.example/mailbox",
		"//evil.example/mailbox",
		"/\\evil.example/mailbox",
		"/\t/evil.example/mailbox",
		"//[",
		"mailbox/inbox",
		"/login",
		"/logout",
		"/api/v1/mailboxes",
		"/agents/EmailAgent/sales%40whispyrcrm.com",
		"",
		null,
	]) {
		assert.equal(safeReturnTo(target), null, String(target));
	}
});

test("a session more than a day old is renewed, so using the portal never signs anyone out", () => {
	const now = 1_800_000_000;
	const day = 24 * 60 * 60;
	assert.equal(shouldRenewSession(now + SESSION_TTL_SECONDS, now), false);
	assert.equal(shouldRenewSession(now + SESSION_TTL_SECONDS - 2 * day, now), true);
	assert.equal(SESSION_TTL_SECONDS, 400 * day);
});
