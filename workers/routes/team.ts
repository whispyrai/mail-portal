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
import { getMailboxStub } from "../lib/email-helpers.ts";
import { recordTeamActivity } from "../lib/team-activity.ts";
import { adminId } from "./admin-alerts.ts";

export type TeamContext = { Bindings: Env; Variables: { session?: SessionClaims } };

export type TeamDependencies = {
	adminId: (c: Context<TeamContext>) => Promise<string | null>;
	activity?: (env: Env) => Promise<TeamActivity[]>;
	recordActivity?: typeof recordTeamActivity;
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
	recordActivity: recordTeamActivity,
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
		await deps.recordActivity?.(c.env, c.var.session!.sub, user.mailbox_address, "Added teammate");
		return c.json(person(user, name), 201);
	});

	app.put("/api/v1/admin/people/:id/password", async (c) => {
		const parsed = SetPersonPasswordBody.safeParse(await c.req.json().catch(() => null));
		if (!parsed.success) return fail(c, 400, "INVALID", "A password is required");
		const user = await deps.getUserById(c.env, c.req.param("id"));
		if (!user) return fail(c, 404, "NOT_FOUND", "Person not found");
		const { hash, salt } = await hashPassword(parsed.data.password, c.env.JWT_SECRET);
		await setUserPassword(c.env, user.id, hash, salt);
		await deps.recordActivity?.(c.env, c.var.session!.sub, user.mailbox_address, "Changed password");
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
		await deps.recordActivity?.(c.env, c.var.session!.sub, user.mailbox_address, "Reactivated teammate");
		return c.body(null, 204);
	});

	// Recorded wherever the admin arrives from: Team's Open mail, the sidebar, a link.
	app.post("/api/v1/admin/mailboxes/:address/opened", async (c) => {
		const actor = await deps.adminId(c);
		if (!actor) return fail(c, 403, "FORBIDDEN", "Forbidden");
		const address = normalizeMailAddress(c.req.param("address"));
		if (!address) return fail(c, 400, "INVALID", "A mailbox address is required");
		await deps.recordActivity?.(c.env, actor, address, "Opened mailbox");
		return c.body(null, 204);
	});

	return app;
}

/**
 * What an administrator did in a mailbox, in plain words: the log's own actions, then the older history it carried.
 * Autosaves, retries and cleanup stay out.
 */
const MAILBOX_ACTIONS: Record<string, string> = {
	"place:inbox": "Moved a conversation to the Inbox",
	"place:done": "Marked a conversation Done",
	"place:junk": "Moved a conversation to Junk",
	"place:trash": "Moved a conversation to Trash",
	later: "Set a conversation for Later",
	read: "Marked mail read",
	unread: "Marked mail unread",
	undo: "Undid an action",
	sent: "Sent mail",
	replied: "Replied",
	draft: "Started a draft",
	draft_discarded: "Discarded a draft",
	outbound_cancelled_recovered_as_draft: "Cancelled a send",
	conversation_done: "Marked a conversation Done",
	conversation_to_inbox: "Moved a conversation to the Inbox",
	conversation_archived: "Archived a conversation",
	conversation_trashed: "Moved a conversation to Trash",
	conversation_snoozed: "Set a conversation for Later",
	conversation_read_state_changed: "Changed read state",
	batch_archive: "Archived mail",
	batch_trash: "Moved mail to Trash",
	batch_mark_read: "Marked mail read",
	batch_mark_unread: "Marked mail unread",
	thread_marked_read: "Marked mail read",
	email_trashed: "Moved mail to Trash",
	email_restored: "Restored mail from Trash",
	email_moved: "Moved mail",
	email_snoozed: "Set mail for Later",
};

function actionLabel({ action, detail }: { action: string; detail: string | number | null }): string | undefined {
	if (action === "team") return detail === null ? undefined : String(detail);
	if (action === "sender") return detail === "allowed" ? "Allowed a sender" : detail === "blocked" ? "Blocked a sender" : "Undid a sender decision";
	if (action === "email_updated") return detail === null ? "Changed mail" : Number(detail) ? "Marked mail read" : "Marked mail unread";
	return MAILBOX_ACTIONS[action];
}

async function listTeamActivity(env: Env): Promise<TeamActivity[]> {
	const [{ results: deactivations }, { results: adminActions }, { results: users }, { results: mailboxes }] = await Promise.all([
		env.DB.prepare(
			`SELECT audit.id, actor.email AS actorEmail, teammate.mailbox_address AS mailbox, audit.created_at AS timestamp
			 FROM credential_recovery_audit audit
			 JOIN users actor ON actor.id = audit.actor_user_id
			 JOIN users teammate ON teammate.id = audit.user_id
			 WHERE audit.event_type = 'account_deactivated' AND audit.actor_user_id <> audit.user_id
			 ORDER BY audit.created_at DESC, audit.id DESC LIMIT 100`,
		).all<Omit<TeamActivity, "action" | "at"> & { timestamp: number }>(),
		env.DB.prepare(
			`SELECT activity.id, activity.action, actor.email AS actorEmail, activity.mailbox, activity.created_at AS timestamp
			 FROM team_activity activity JOIN users actor ON actor.id = activity.actor_id
			 ORDER BY activity.created_at DESC, activity.id DESC LIMIT 100`,
		).all<Omit<TeamActivity, "at"> & { timestamp: number }>(),
		env.DB.prepare("SELECT id, email, role FROM users").all<{ id: string; email: string; role: string }>(),
		env.DB.prepare("SELECT id, address, owner_user_id FROM mailboxes")
			.all<{ id: string; address: string; owner_user_id: string | null }>(),
	]);
	const emailByActor = new Map(users.map(({ id, email }) => [id, email]));
	const actors = users.filter(({ role }) => role === "ADMIN").map(({ id }) => id);
	// An admin acting in a teammate's personal mailbox, recorded as that admin.
	const inMailboxes = await Promise.all(mailboxes.map(async ({ id, address, owner_user_id }) => {
		const events = await getMailboxStub(env, id).listAdminMailboxActivity(actors, null, 100, owner_user_id);
		return events.flatMap((event) => {
			const action = actionLabel(event);
			const actorEmail = emailByActor.get(event.actor_id);
			return action && actorEmail ? [{
				id: event.id, action, actorEmail, mailbox: address, at: event.occurred_at,
				...(event.email_id ? { message: { id: event.email_id, subject: event.subject || "(No subject)" } } : {}),
			}] : [];
		});
	}));
	return [
		...deactivations.map(({ timestamp, ...entry }) => ({ ...entry, action: "Deactivated teammate", at: new Date(timestamp).toISOString() })),
		...adminActions.map(({ timestamp, ...entry }) => ({ ...entry, at: new Date(timestamp).toISOString() })),
		...inMailboxes.flat(),
	].sort((a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id)).slice(0, 100);
}

export const teamRoutes = createTeamRoutes();
