import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Hono } from "hono";
import { hashPassword, verifySession, type SessionClaims } from "../lib/auth.ts";
import type { MailboxContext } from "../lib/mailbox.ts";
import type { Env } from "../types.ts";
import { createAccountRoutes } from "./account.ts";

const SECRET = "test-secret";

function d1(database: DatabaseSync): D1Database {
	const statement = (sql: string, values: unknown[] = []) => ({
		bind: (...next: unknown[]) => statement(sql, next),
		first: async () => database.prepare(sql).get(...(values as never[])) ?? null,
		all: async () => ({ results: database.prepare(sql).all(...(values as never[])) }),
		run: async () => ({ meta: { changes: Number(database.prepare(sql).run(...(values as never[])).changes) } }),
	});
	return {
		prepare: (sql: string) => statement(sql),
		batch: async (statements: ReturnType<typeof statement>[]) => {
			database.exec("BEGIN");
			const results = [];
			for (const s of statements) results.push(await s.run());
			database.exec("COMMIT");
			return results;
		},
	} as unknown as D1Database;
}

async function setup() {
	const database = new DatabaseSync(":memory:");
	const directory = new URL("../../migrations/", import.meta.url);
	for (const file of readdirSync(directory).filter((name) => name.endsWith(".sql")).sort()) {
		database.exec(readFileSync(new URL(file, directory), "utf8"));
	}
	const { hash, salt } = await hashPassword("old-password", SECRET);
	for (const id of ["usr_me", "usr_other"]) {
		database.prepare(
			`INSERT INTO users (id, email, password_hash, password_salt, session_version, role, is_active,
			  mailbox_address, mcp_token_hash, recovery_email, ownership_confirmed_at, created_at, updated_at)
			 VALUES (?, ?, ?, ?, 2, 'AGENT', 1, ?, NULL, NULL, 1, 1, 1)`,
		).run(id, `${id}@wiserchat.ai`, hash, salt, `${id}@wiserchat.ai`);
		database.prepare(
			`INSERT INTO mailboxes (id, address, type, owner_user_id, is_active, created_at, updated_at)
			 VALUES (?, ?, 'PERSONAL', ?, 1, 1, 1)`,
		).run(`${id}@wiserchat.ai`, `${id}@wiserchat.ai`, id);
	}
	database.exec(`
		INSERT INTO passkeys (id, user_id, session_version, public_key, counter, created_at) VALUES
		  ('pk_live', 'usr_me', 2, 'key', 0, 20),
		  ('pk_old', 'usr_me', 1, 'key', 0, 10),
		  ('pk_theirs', 'usr_other', 2, 'key', 0, 30);
	`);
	const env = { DB: d1(database), JWT_SECRET: SECRET, DOMAINS: "wiserchat.ai" } as unknown as Env;
	const reconciled: string[] = [];
	const session: SessionClaims = {
		sub: "usr_me",
		email: "usr_me@wiserchat.ai",
		role: "AGENT",
		mailbox: "usr_me@wiserchat.ai",
		sessionVersion: 2,
	};
	const app = new Hono<MailboxContext>();
	app.use("*", async (c, next) => {
		c.set("session", session);
		c.set("authorizedMailboxId", "usr_me@wiserchat.ai");
		await next();
	});
	app.route("/", createAccountRoutes({
		reconcileAgentConnections: async (_env, userId) => void reconciled.push(userId),
	}));
	const call = (method: string, path: string, body?: unknown) =>
		app.request(path, {
			method,
			body: body === undefined ? undefined : JSON.stringify(body),
			headers: { "content-type": "application/json" },
		}, env);
	const version = () =>
		(database.prepare("SELECT session_version FROM users WHERE id = 'usr_me'").get() as { session_version: number })
			.session_version;
	return { database, call, session, reconciled, version };
}

async function cookieVersion(response: Response) {
	const jwt = /session=([^;]+)/.exec(response.headers.get("set-cookie") ?? "")?.[1];
	assert.ok(jwt);
	return (await verifySession(jwt, SECRET))?.sessionVersion;
}

test("account shows default preferences and only the live generation's own passkeys", async () => {
	const { call } = await setup();
	const response = await call("GET", "/api/v1/account");
	assert.equal(response.status, 200);
	assert.deepEqual(await response.json(), {
		preferences: { theme: "system", quietHours: null },
		passkeys: [{ id: "pk_live", createdAt: 20 }],
	});
});

test("preferences update partially, clear quiet hours with null and reject bad input", async () => {
	const { call } = await setup();
	const quietHours = { start: "22:00", end: "07:00", timeZone: "Africa/Cairo" };
	assert.deepEqual(await (await call("PUT", "/api/v1/account/preferences", { quietHours })).json(), {
		theme: "system",
		quietHours,
	});
	assert.deepEqual(await (await call("PUT", "/api/v1/account/preferences", { theme: "dark" })).json(), {
		theme: "dark",
		quietHours,
	});
	assert.deepEqual(await (await call("PUT", "/api/v1/account/preferences", { quietHours: null })).json(), {
		theme: "dark",
		quietHours: null,
	});
	for (const body of [
		{ theme: "blue" },
		{ quietHours: { ...quietHours, timeZone: "Mars/Olympus" } },
		{ quietHours: { ...quietHours, start: "24:00" } },
		{ quietHours: { ...quietHours, end: "22:00" } },
	]) {
		const response = await call("PUT", "/api/v1/account/preferences", body);
		assert.equal(response.status, 400, JSON.stringify(body));
	}
	assert.deepEqual((await (await call("GET", "/api/v1/account")).json() as { preferences: unknown }).preferences, {
		theme: "dark",
		quietHours: null,
	});
});

test("a wrong current password changes nothing", async () => {
	const { call, version, reconciled } = await setup();
	const response = await call("POST", "/api/v1/account/password", {
		currentPassword: "nope",
		newPassword: "new-password",
	});
	assert.equal(response.status, 403);
	assert.equal(((await response.json()) as { code: string }).code, "WRONG_PASSWORD");
	assert.equal(version(), 2);
	assert.deepEqual(reconciled, []);
});

test("changing the password ends other sessions and keeps this one on the new generation", async () => {
	const { database, call, session, version, reconciled } = await setup();
	const response = await call("POST", "/api/v1/account/password", {
		currentPassword: "old-password",
		newPassword: "new-password",
	});
	assert.equal(response.status, 204);
	assert.equal(version(), 3);
	assert.equal(await cookieVersion(response), 3);
	assert.equal(session.sessionVersion, 3);
	assert.deepEqual(reconciled, ["usr_me"]);
	const user = database.prepare("SELECT password_hash, password_salt FROM users WHERE id = 'usr_me'").get() as {
		password_hash: string;
		password_salt: string;
	};
	assert.equal((await hashPassword("new-password", SECRET, user.password_salt)).hash, user.password_hash);
});

test("signing out other devices moves to the next generation and keeps this browser in", async () => {
	const { call, session, version, reconciled } = await setup();
	const response = await call("POST", "/api/v1/account/sign-out-others");
	assert.equal(response.status, 204);
	assert.equal(version(), 3);
	assert.equal(await cookieVersion(response), 3);
	assert.equal(session.sessionVersion, 3);
	assert.deepEqual(reconciled, ["usr_me"]);
	const account = (await (await call("GET", "/api/v1/account")).json()) as { passkeys: unknown[] };
	assert.deepEqual(account.passkeys, []);
});

test("a person removes only their own passkeys", async () => {
	const { call, database } = await setup();
	assert.equal((await call("DELETE", "/api/v1/account/passkeys/pk_theirs")).status, 404);
	assert.equal((await call("DELETE", "/api/v1/account/passkeys/pk_live")).status, 204);
	assert.deepEqual(
		database.prepare("SELECT id FROM passkeys ORDER BY id").all().map((row) => row.id),
		["pk_old", "pk_theirs"],
	);
});

test("a device's notification scope defaults to all and is stored per person, mailbox and device", async () => {
	const { call, database } = await setup();
	const path = "/api/v1/mailboxes/usr_me@wiserchat.ai/notification-scope";
	assert.deepEqual(await (await call("GET", `${path}?subscriptionId=sub-1`)).json(), {
		subscriptionId: "sub-1",
		scope: "all",
	});
	assert.deepEqual(await (await call("PUT", path, { subscriptionId: "sub-1", scope: "needs_reply" })).json(), {
		subscriptionId: "sub-1",
		scope: "needs_reply",
	});
	assert.deepEqual(await (await call("GET", `${path}?subscriptionId=sub-1`)).json(), {
		subscriptionId: "sub-1",
		scope: "needs_reply",
	});
	assert.equal((await call("PUT", path, { subscriptionId: "sub-1", scope: "loud" })).status, 400);
	assert.equal((await call("GET", path)).status, 400);
	assert.deepEqual(
		{ ...database.prepare("SELECT user_id, mailbox_id, subscription_id, scope FROM push_notification_scopes").get() },
		{ user_id: "usr_me", mailbox_id: "usr_me@wiserchat.ai", subscription_id: "sub-1", scope: "needs_reply" },
	);
});
