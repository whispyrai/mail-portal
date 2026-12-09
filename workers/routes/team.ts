import { Hono, type Context } from "hono";
import { z } from "zod";
import {
	PERSON_ROLES,
	type CreatePersonRequest,
	type Person,
	type SetPersonPasswordRequest,
	type TeamErrorCode,
	type TeamActivity,
} from "../../shared/team.ts";
import { accountLifecycle } from "../lib/account-lifecycle-runtime.ts";
import {
	provisionAccount,
	type ProvisionAccountInput,
} from "../lib/account-provisioning.ts";
import { hashPassword, type SessionClaims } from "../lib/auth.ts";
import {
	isAddressInConfiguredMailDomains,
	normalizeMailAddress,
} from "../lib/mail-address.ts";
import {
	getUserByEmail,
	getUserById,
	listUsers,
	setUserPassword,
	type User,
} from "../lib/users.ts";
import type { Env } from "../types.ts";
import { adminId } from "./admin-alerts.ts";

export type TeamContext = { Bindings: Env; Variables: { session?: SessionClaims } };

export type TeamDependencies = {
	adminId: (c: Context<TeamContext>) => Promise<string | null>;
	activity?: (env: Env) => Promise<TeamActivity[]>;
	listUsers: (env: Env) => Promise<User[]>;
	getUserById: (env: Env, id: string) => Promise<User | undefined>;
	mailboxName: (env: Env, address: string) => Promise<string | null>;
	addressTaken: (env: Env, address: string) => Promise<boolean>;
	provisionAccount: (env: Env, input: ProvisionAccountInput) => Promise<User>;
	lifecycle: (env: Env) => {
		deactivate(userId: string, adminId: string): Promise<unknown>;
		activate(userId: string): Promise<void>;
	};
};

const CreatePersonBody: z.ZodType<CreatePersonRequest> = z.object({
	address: z.string(),
	name: z.string().trim().min(1),
	password: z.string().min(1),
	role: z.enum(PERSON_ROLES),
});

const SetPersonPasswordBody: z.ZodType<SetPersonPasswordRequest> = z.object({
	password: z.string().min(1),
});

const productionDependencies: TeamDependencies = {
	adminId,
	listUsers,
	getUserById,
	async mailboxName(env, address) {
		const settings = await env.BUCKET.get(`mailboxes/${address}.json`);
		if (!settings) return null;
		const { fromName } = await settings.json<{ fromName?: string }>();
		return fromName ?? null;
	},
	async addressTaken(env, address) {
		const [user, mailbox] = await Promise.all([
			getUserByEmail(env, address),
			env.BUCKET.head(`mailboxes/${address}.json`),
		]);
		return Boolean(user || mailbox);
	},
	provisionAccount,
	lifecycle: (env) => accountLifecycle(env),
};

function person(user: User, name: string | null): Person {
	return {
		id: user.id,
		email: user.email,
		name,
		role: user.role,
		isActive: user.is_active === 1,
		mailboxAddress: user.mailbox_address,
		createdAt: user.created_at,
	};
}

export function createTeamRoutes(deps: TeamDependencies = productionDependencies) {
	const app = new Hono<TeamContext>();
	const fail = (c: Context<TeamContext>, status: 400 | 403 | 404 | 409, code: TeamErrorCode, error: string) =>
		c.json({ error, code }, status);

	app.use("/api/v1/admin/people/*", async (c, next) => {
		if (!(await deps.adminId(c))) return fail(c, 403, "FORBIDDEN", "Forbidden");
		await next();
	});

	app.get("/api/v1/admin/activity", async (c) => {
		if (!(await deps.adminId(c))) return fail(c, 403, "FORBIDDEN", "Forbidden");
		const entries = await (deps.activity ?? listTeamActivity)(c.env);
		if (!(await deps.adminId(c))) return fail(c, 403, "FORBIDDEN", "Forbidden");
		return c.json({ entries });
	});

	app.get("/api/v1/admin/people", async (c) => {
		const users = await deps.listUsers(c.env);
		const names = await Promise.all(
			users.map((user) => deps.mailboxName(c.env, user.mailbox_address)),
		);
		return c.json({ people: users.map((user, i) => person(user, names[i]!)) });
	});

	app.post("/api/v1/admin/people", async (c) => {
		const parsed = CreatePersonBody.safeParse(await c.req.json().catch(() => null));
		if (!parsed.success) return fail(c, 400, "INVALID", "Address, name, password and role are required");
		const { name, password, role } = parsed.data;
		const address = normalizeMailAddress(parsed.data.address);
		const allowlist = (c.env.EMAIL_ADDRESSES ?? []) as string[];
		if (
			!address ||
			!isAddressInConfiguredMailDomains(address, c.env.DOMAINS) ||
			(allowlist.length > 0 && !allowlist.some((allowed) => allowed.toLowerCase() === address))
		) {
			return fail(c, 403, "ADDRESS_NOT_ALLOWED", "The address must use a configured mail domain");
		}
		if (await deps.addressTaken(c.env, address)) {
			return fail(c, 409, "ADDRESS_TAKEN", "That address is already in use");
		}
		const { hash, salt } = await hashPassword(password, c.env.JWT_SECRET);
		const user = await deps.provisionAccount(c.env, {
			email: address,
			passwordHash: hash,
			passwordSalt: salt,
			role,
			mailboxAddress: address,
			displayName: name,
			ownershipConfirmedAt: Date.now(),
		});
		return c.json(person(user, name), 201);
	});

	app.put("/api/v1/admin/people/:id/password", async (c) => {
		const parsed = SetPersonPasswordBody.safeParse(await c.req.json().catch(() => null));
		if (!parsed.success) return fail(c, 400, "INVALID", "A password is required");
		const user = await deps.getUserById(c.env, c.req.param("id"));
		if (!user) return fail(c, 404, "NOT_FOUND", "Person not found");
		const { hash, salt } = await hashPassword(parsed.data.password, c.env.JWT_SECRET);
		await setUserPassword(c.env, user.id, hash, salt);
		return c.body(null, 204);
	});

	app.post("/api/v1/admin/people/:id/deactivate", async (c) => {
		const user = await deps.getUserById(c.env, c.req.param("id"));
		if (!user) return fail(c, 404, "NOT_FOUND", "Person not found");
		if (user.id === c.var.session!.sub) return fail(c, 409, "SELF_DEACTIVATION", "You cannot deactivate yourself");
		await deps.lifecycle(c.env).deactivate(user.id, c.var.session!.sub);
		return c.body(null, 204);
	});

	app.post("/api/v1/admin/people/:id/reactivate", async (c) => {
		const user = await deps.getUserById(c.env, c.req.param("id"));
		if (!user) return fail(c, 404, "NOT_FOUND", "Person not found");
		await deps.lifecycle(c.env).activate(user.id);
		return c.body(null, 204);
	});

	return app;
}

async function listTeamActivity(env: Env): Promise<TeamActivity[]> {
	const { results } = await env.DB.prepare(
		`SELECT audit.id, actor.email AS actorEmail, teammate.mailbox_address AS mailbox, audit.created_at AS timestamp
		 FROM credential_recovery_audit audit
		 JOIN users actor ON actor.id = audit.actor_user_id
		 JOIN users teammate ON teammate.id = audit.user_id
		 WHERE audit.event_type = 'account_deactivated' AND audit.actor_user_id <> audit.user_id
		 ORDER BY audit.created_at DESC, audit.id DESC LIMIT 100`,
	).all<Omit<TeamActivity, "action" | "at"> & { timestamp: number }>();
	return results.map(({ timestamp, ...entry }) => ({ ...entry, action: "Deactivated teammate", at: new Date(timestamp).toISOString() }));
}

export const teamRoutes = createTeamRoutes();
