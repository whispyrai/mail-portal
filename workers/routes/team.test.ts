import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Hono } from "hono";
import type { Person } from "../../shared/team.ts";
import { createAccountLifecycle } from "../lib/account-lifecycle.ts";
import type { ProvisionAccountInput } from "../lib/account-provisioning.ts";
import type { SessionClaims } from "../lib/auth.ts";
import { getUserById, type User } from "../lib/users.ts";
import type { Env } from "../types.ts";
import { createTeamRoutes, type TeamContext, type TeamDependencies } from "./team.ts";

const adminSession: SessionClaims = {
	sub: "usr_admin",
	email: "admin@wiserchat.ai",
	role: "ADMIN",
	mailbox: "admin@wiserchat.ai",
};

function userRow(overrides: Partial<User> = {}): User {
	return {
		id: "usr_agent",
		email: "agent@wiserchat.ai",
		password_hash: "hash",
		password_salt: "salt",
		session_version: 1,
		role: "AGENT",
		is_active: 1,
		mailbox_address: "agent@wiserchat.ai",
		mcp_token_hash: null,
		recovery_email: null,
		ownership_confirmed_at: 1,
		created_at: 1_700_000_000_000,
		updated_at: 1_700_000_000_000,
		...overrides,
	};
}

function deps(overrides: Partial<TeamDependencies> = {}): TeamDependencies {
	return {
		adminId: async (c) => c.var.session?.role === "ADMIN" ? c.var.session.sub : null,
		listUsers: async () => [userRow()],
		getUserById: async (_env, id) => (id === "usr_agent" ? userRow() : undefined),
		mailboxName: async () => "Agent Smith",
		addressTaken: async () => false,
		provisionAccount: async () => userRow(),
		lifecycle: () => ({ async deactivate() {}, async activate() {} }),
		...overrides,
	};
}

const baseEnv = { JWT_SECRET: "test-secret", DOMAINS: "wiserchat.ai", EMAIL_ADDRESSES: [] } as unknown as Env;

function request(
	dependencies: TeamDependencies,
	path: string,
	init: RequestInit = {},
	options: { session?: SessionClaims; env?: Env } = {},
) {
	const app = new Hono<TeamContext>();
	app.use("*", async (c, next) => {
		c.set("session", options.session ?? adminSession);
		await next();
	});
	app.route("/", createTeamRoutes(dependencies));
	return app.request(
		path,
		{ ...init, headers: { "content-type": "application/json" } },
		options.env ?? baseEnv,
	);
}

function d1(database: DatabaseSync): D1Database {
	const statement = (sql: string, values: unknown[] = []) => ({
		bind: (...next: unknown[]) => statement(sql, next),
		all: async () => ({ success: true, results: database.prepare(sql).all(...(values as never[])), meta: { changes: 0 } }),
		raw: async () => database.prepare(sql).all(...(values as never[])).map((row) => Object.values(row)),
		run: async () => ({ success: true, results: database.prepare(sql).all(...(values as never[])), meta: { changes: 0 } }),
	});
	return {
		prepare: (sql: string) => statement(sql),
		batch: async (statements: ReturnType<typeof statement>[]) => {
			database.exec("BEGIN");
			const results = [];
			for (const s of statements) results.push(await s.all());
			database.exec("COMMIT");
			return results;
		},
	} as unknown as D1Database;
}

function migratedDatabase(): DatabaseSync {
	const database = new DatabaseSync(":memory:");
	const directory = new URL("../../migrations/", import.meta.url);
	for (const file of readdirSync(directory).filter((name) => name.endsWith(".sql")).sort()) {
		database.exec(readFileSync(new URL(file, directory), "utf8"));
	}
	return database;
}

test("every people endpoint is admin-only", async () => {
	const agent: SessionClaims = { ...adminSession, sub: "usr_agent", role: "AGENT" };
	for (const [method, path] of [
		["GET", "/api/v1/admin/people"],
		["POST", "/api/v1/admin/people"],
		["PUT", "/api/v1/admin/people/usr_agent/password"],
		["POST", "/api/v1/admin/people/usr_agent/deactivate"],
		["POST", "/api/v1/admin/people/usr_agent/reactivate"],
	] as const) {
		const response = await request(deps(), path, { method, body: method === "GET" ? undefined : "{}" }, { session: agent });
		assert.equal(response.status, 403, `${method} ${path}`);
		assert.deepEqual(await response.json(), { error: "Forbidden", code: "FORBIDDEN" });
	}
});

test("lists people with their mailbox name", async () => {
	const response = await request(deps(), "/api/v1/admin/people");
	assert.equal(response.status, 200);
	assert.deepEqual(await response.json(), {
		people: [{
			id: "usr_agent",
			email: "agent@wiserchat.ai",
			name: "Agent Smith",
			role: "AGENT",
			isActive: true,
			mailboxAddress: "agent@wiserchat.ai",
			createdAt: 1_700_000_000_000,
		}],
	});
});

test("creates a person's sign-in and mailbox in one step", async () => {
	const provisioned: ProvisionAccountInput[] = [];
	const response = await request(
		deps({
			async provisionAccount(_env, input) {
				provisioned.push(input);
				return userRow({ id: "usr_new", email: input.email, mailbox_address: input.mailboxAddress, role: input.role });
			},
		}),
		"/api/v1/admin/people",
		{ method: "POST", body: JSON.stringify({ address: " New@WiserChat.ai ", name: "New Person", password: "pw", role: "ADMIN" }) },
	);
	assert.equal(response.status, 201);
	const created = (await response.json()) as Person;
	assert.equal(created.email, "new@wiserchat.ai");
	assert.equal(created.name, "New Person");
	assert.equal(created.role, "ADMIN");
	assert.equal(provisioned.length, 1);
	const [input] = provisioned;
	assert.equal(input!.email, "new@wiserchat.ai");
	assert.equal(input!.mailboxAddress, "new@wiserchat.ai");
	assert.equal(input!.displayName, "New Person");
	assert.equal(input!.role, "ADMIN");
	assert.notEqual(input!.passwordHash, "pw");
	assert.equal(typeof input!.ownershipConfirmedAt, "number");
});

test("create rejects bad bodies, foreign domains and taken addresses", async () => {
	const post = (dependencies: TeamDependencies, body: unknown) =>
		request(dependencies, "/api/v1/admin/people", { method: "POST", body: JSON.stringify(body) });
	const valid = { address: "x@wiserchat.ai", name: "X", password: "pw", role: "AGENT" };

	const invalid = await post(deps(), { ...valid, role: "OWNER" });
	assert.equal(invalid.status, 400);
	assert.equal(((await invalid.json()) as { code: string }).code, "INVALID");

	const foreign = await post(deps(), { ...valid, address: "x@elsewhere.com" });
	assert.equal(foreign.status, 403);
	assert.equal(((await foreign.json()) as { code: string }).code, "ADDRESS_NOT_ALLOWED");

	const taken = await post(deps({ addressTaken: async () => true }), valid);
	assert.equal(taken.status, 409);
	assert.equal(((await taken.json()) as { code: string }).code, "ADDRESS_TAKEN");
});

test("setting a password ends the person's sessions and agent connections", async () => {
	const database = migratedDatabase();
	database.exec(`
		INSERT INTO users (id, email, password_hash, password_salt, session_version, role, is_active,
		  mailbox_address, mcp_token_hash, recovery_email, ownership_confirmed_at, created_at, updated_at)
		VALUES ('usr_agent', 'agent@wiserchat.ai', 'old', 'old', 3, 'AGENT', 1,
		  'agent@wiserchat.ai', 'mcp', NULL, NULL, 1, 1);
		INSERT INTO mailboxes (id, address, type, owner_user_id, is_active, created_at, updated_at)
		VALUES ('agent@wiserchat.ai', 'agent@wiserchat.ai', 'PERSONAL', 'usr_agent', 1, 1, 1);
	`);
	const env = { ...baseEnv, DB: d1(database) } as Env;
	const response = await request(
		deps({ getUserById }),
		"/api/v1/admin/people/usr_agent/password",
		{ method: "PUT", body: JSON.stringify({ password: "new-password" }) },
		{ env },
	);
	assert.equal(response.status, 204);
	const user = database.prepare("SELECT * FROM users WHERE id = 'usr_agent'").get() as User;
	assert.equal(user.session_version, 4);
	assert.notEqual(user.password_hash, "old");
	assert.equal(user.mcp_token_hash, null);
	assert.equal(typeof user.ownership_confirmed_at, "number");

	const missing = await request(deps({ getUserById }), "/api/v1/admin/people/usr_nobody/password", {
		method: "PUT",
		body: JSON.stringify({ password: "x" }),
	}, { env });
	assert.equal(missing.status, 404);
});

test("deactivating a person ends sessions and web push on every mailbox", async () => {
	const calls: string[] = [];
	const lifecycle = createAccountLifecycle({
		store: {
			async deactivate(input) {
				calls.push(`store:${input.userId}`);
				return { mailboxIds: ["agent@wiserchat.ai", "support@wiserchat.ai"] };
			},
			async activate(userId) {
				calls.push(`activate:${userId}`);
			},
		},
		purgePush: async (userId, mailboxId) => void calls.push(`push:${userId}:${mailboxId}`),
	});
	const dependencies = deps({ lifecycle: () => lifecycle });

	const deactivated = await request(dependencies, "/api/v1/admin/people/usr_agent/deactivate", { method: "POST" });
	assert.equal(deactivated.status, 204);
	assert.deepEqual(calls.sort(), [
		"push:usr_agent:agent@wiserchat.ai",
		"push:usr_agent:support@wiserchat.ai",
		"store:usr_agent",
	]);

	calls.length = 0;
	const reactivated = await request(dependencies, "/api/v1/admin/people/usr_agent/reactivate", { method: "POST" });
	assert.equal(reactivated.status, 204);
	assert.deepEqual(calls, ["activate:usr_agent"]);
});

test("an admin cannot deactivate themselves and unknown people are 404", async () => {
	const self = await request(
		deps({ getUserById: async () => userRow({ id: "usr_admin", role: "ADMIN" }) }),
		"/api/v1/admin/people/usr_admin/deactivate",
		{ method: "POST" },
	);
	assert.equal(self.status, 409);
	assert.equal(((await self.json()) as { code: string }).code, "SELF_DEACTIVATION");

	const missing = await request(deps(), "/api/v1/admin/people/usr_nobody/reactivate", { method: "POST" });
	assert.equal(missing.status, 404);
});

test("Team activity shows the acting admin and affected mailbox, only to admins", async () => {
	const database = migratedDatabase();
	database.exec(`
		INSERT INTO users (id, email, password_hash, password_salt, session_version, role, is_active, mailbox_address, created_at, updated_at)
		VALUES ('usr_admin', 'admin@wiserchat.ai', 'test', 'test', 1, 'ADMIN', 1, 'admin@wiserchat.ai', 1, 1),
		       ('usr_agent', 'agent@wiserchat.ai', 'test', 'test', 1, 'AGENT', 0, 'agent@wiserchat.ai', 1, 1);
		INSERT INTO credential_recovery_audit (id, user_id, event_type, actor_user_id, created_at)
		VALUES ('deactivated', 'usr_agent', 'account_deactivated', 'usr_admin', 1000),
		       ('recovery', 'usr_agent', 'credentials_recovered', 'usr_admin', 2000);
		INSERT INTO mailboxes (id, address, type, owner_user_id, is_active, created_at, updated_at)
		VALUES ('agent@wiserchat.ai', 'agent@wiserchat.ai', 'PERSONAL', 'usr_agent', 0, 1, 1),
		       ('admin@wiserchat.ai', 'admin@wiserchat.ai', 'PERSONAL', 'usr_admin', 1, 1, 1),
		       ('sales@wiserchat.ai', 'sales@wiserchat.ai', 'SHARED', NULL, 1, 1, 1);
	`);
	const asked: { mailbox: string; actors: string[]; ownerId: string }[] = [];
	const MAILBOX = {
		idFromName: (name: string) => name,
		get: (mailbox: string) => ({
			async listAdminMailboxActivity(actors: string[], _before: string | null, _limit: number, ownerId: string) {
				asked.push({ mailbox, actors, ownerId });
				return mailbox === "agent@wiserchat.ai" ? [
					{ id: "event:7", actor_id: "usr_admin", action: "batch_archive", occurred_at: "2026-12-09T10:00:00.000Z", conversations: 1 },
					{ id: "all-read", actor_id: "usr_admin", action: "read", occurred_at: "2026-12-09T09:30:00.000Z", email_id: "m", subject: "News", conversations: 140 },
					{ id: "autosave", actor_id: "usr_admin", action: "draft_updated", occurred_at: "2026-12-09T09:00:00.000Z" },
				] : mailbox === "sales@wiserchat.ai" ? [{ id: "event:7", actor_id: "usr_admin", action: "batch_archive", occurred_at: "2026-12-09T08:00:00.000Z", conversations: 2 }] : [];
			},
		}),
	};
	const env = { ...baseEnv, DB: d1(database), MAILBOX } as unknown as Env;
	const endpoint = "/api/v1/admin/activity";
	const result = await request(deps(), endpoint, {}, { env });
	assert.equal(result.status, 200);
	assert.deepEqual(await result.json(), { entries: [{
		id: "agent@wiserchat.ai/event:7", action: "Marked mail Done", actorEmail: "admin@wiserchat.ai",
		mailbox: "agent@wiserchat.ai", at: "2026-12-09T10:00:00.000Z",
	}, {
		id: "agent@wiserchat.ai/all-read", action: "Marked mail read", actorEmail: "admin@wiserchat.ai",
		mailbox: "agent@wiserchat.ai", at: "2026-12-09T09:30:00.000Z", conversations: 140,
	}, {
		id: "sales@wiserchat.ai/event:7", action: "Marked mail Done", actorEmail: "admin@wiserchat.ai",
		mailbox: "sales@wiserchat.ai", at: "2026-12-09T08:00:00.000Z", conversations: 2,
	}, {
		id: "deactivated", action: "Deactivated teammate", actorEmail: "admin@wiserchat.ai",
		mailbox: "agent@wiserchat.ai", at: "1970-01-01T00:00:01.000Z",
	}] });
	// The mailbox read filters out ordinary actions by its owner, but keeps Brief corrections.
	assert.deepEqual(asked.find(({ mailbox }) => mailbox === "admin@wiserchat.ai"), { mailbox: "admin@wiserchat.ai", actors: ["usr_admin"], ownerId: "usr_admin" });
	const member = await request(deps(), endpoint, {}, { env, session: { ...adminSession, role: "AGENT" } });
	assert.equal(member.status, 403);
});
