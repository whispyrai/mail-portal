import { Hono, type Context } from "hono";
import { requestRestore, restoreRecordKey, type RestoreAnswer } from "../durableObject/migrate-mailbox.ts";
import { z } from "zod";
import type { SessionClaims } from "../lib/auth.ts";
import {
	MailboxAccessError,
	mailboxAccess,
	type MailboxManagementRow,
	type MailboxMember,
	type SharedMailboxManagementAccess,
} from "../lib/mailbox-access.ts";
import { normalizeMailAddress } from "../lib/mail-address.ts";
import { recordTeamActivity } from "../lib/team-activity.ts";
import { getUserById } from "../lib/users.ts";
import type { Env } from "../types.ts";

export type SharedMailboxAdminContext = {
	Bindings: Env;
	Variables: { session?: SessionClaims };
};

export type SharedMailboxAdminDependencies = {
	access: (env: Env) => SharedMailboxManagementAccess;
	mailboxMetadataExists: (env: Env, address: string) => Promise<boolean>;
	recordActivity?: typeof recordTeamActivity;
	memberEmail?: (env: Env, id: string) => Promise<string | undefined>;
	revokeMemberSideEffects?: (
		env: Env,
		mailboxId: string,
		userId: string,
	) => Promise<void>;
	warmMailbox?: (env: Env, address: string) => Promise<void>;
	restoreMailbox?: (env: Env, address: string, by: string) => Promise<RestoreAnswer>;
	releaseMailbox?: (env: Env, address: string) => Promise<void>;
};

const RegisterSharedMailboxBody = z.object({
	address: z.string(),
});

const AddSharedMailboxMemberBody = z.object({
	userId: z.string().min(1),
});

function mailboxMetadata(row: MailboxManagementRow) {
	return {
		id: row.id,
		address: row.address,
		type: row.type,
		isActive: row.is_active === 1,
		ownerUserId: row.owner_user_id,
		memberCount: row.member_count,
	};
}

function registeredMailboxMetadata(
	row: Awaited<ReturnType<SharedMailboxManagementAccess["registerSharedMailbox"]>>,
) {
	return {
		id: row.id,
		address: row.address,
		type: row.type,
		isActive: row.is_active === 1,
		ownerUserId: row.owner_user_id,
	};
}

function memberMetadata(member: MailboxMember) {
	return {
		id: member.id,
		email: member.email,
		role: member.role,
		isActive: member.is_active === 1,
	};
}

const productionDependencies: SharedMailboxAdminDependencies = {
	access: mailboxAccess,
	recordActivity: recordTeamActivity,
	memberEmail: async (env, id) => (await getUserById(env, id))?.email,
	async mailboxMetadataExists(env, address) {
		return Boolean(await env.BUCKET.head(`mailboxes/${address}.json`));
	},
	async revokeMemberSideEffects(env, mailboxId, userId) {
		const stub = env.MAILBOX.get(env.MAILBOX.idFromName(mailboxId));
		try {
			await stub.removePushSubscriptionsForUser(userId);
		} catch (error) {
			console.error("[shared-mailbox] push cleanup failed after revocation", {
				mailboxId,
				userId,
				errorName: error instanceof Error ? error.name : "UnknownError",
			});
		}

	},
	async warmMailbox(env, address) {
		await env.MAILBOX.get(env.MAILBOX.idFromName(address)).getFolders();
	},
	restoreMailbox: requestRestore,
	async releaseMailbox(env, address) {
		await env.BUCKET.delete(restoreRecordKey(env.MAILBOX.idFromName(address).toString()));
	},
};

export function createSharedMailboxAdminApp(
	dependencies: SharedMailboxAdminDependencies = productionDependencies,
) {
	const app = new Hono<SharedMailboxAdminContext>();

	app.onError((error, c) => {
		if (error instanceof MailboxAccessError) {
			if (error.code === "FORBIDDEN") {
				return c.json({ error: error.message }, 403);
			}
			if (error.code === "NOT_FOUND") {
				return c.json({ error: error.message }, 404);
			}
			return c.json({ error: error.message }, 409);
		}
		throw error;
	});

	app.use("*", async (c, next) => {
		if (!c.get("session")) return c.json({ error: "Unauthorized" }, 401);
		await next();
	});

	app.get("/mailboxes", async (c) => {
		const session = c.get("session")!;
		const access = dependencies.access(c.env);
		const read = await access.listManagedMailboxes(session.sub).then(
			(rows) => ({ status: "success" as const, rows }),
			(error: unknown) => ({ status: "failed" as const, error }),
		);
		await access.requireMailboxAdministrator(session.sub);
		if (read.status === "failed") throw read.error;
		return c.json({ mailboxes: read.rows.map(mailboxMetadata) });
	});

	// A mailbox migrates when it first wakes after a deploy. scripts/warm-mailboxes.mjs wakes each registered mailbox
	// through this route so no one's first open pays for it; it answers how long the wake took and nothing of the mailbox.
	const managedAddress = async (c: Context<SharedMailboxAdminContext>) => {
		const address = normalizeMailAddress(c.req.param("address") ?? "");
		const registered = await dependencies.access(c.env).listManagedMailboxes(c.get("session")!.sub);
		return address && registered.some((mailbox) => mailbox.address === address) ? address : null;
	};

	app.post("/mailboxes/:address/warm", async (c) => {
		const address = await managedAddress(c);
		if (!address) return c.json({ error: "Mailbox not found" }, 404);
		const started = Date.now();
		await dependencies.warmMailbox?.(c.env, address);
		return c.json({ address, ms: Date.now() - started });
	});

	// Rollback of a release (durableObject/migrate-mailbox.ts, scripts/restore-mailboxes.mjs): the mailbox goes back to just
	// before the release's migrations ran and is held there until it is released, once the release is fixed.
	app.post("/mailboxes/:address/restore", async (c) => {
		const address = await managedAddress(c);
		if (!address || !dependencies.restoreMailbox) return c.json({ error: "Mailbox not found" }, 404);
		return c.json({ address, ...(await dependencies.restoreMailbox(c.env, address, c.get("session")!.sub)) });
	});

	app.delete("/mailboxes/:address/restore", async (c) => {
		const address = await managedAddress(c);
		if (!address || !dependencies.releaseMailbox) return c.json({ error: "Mailbox not found" }, 404);
		await dependencies.releaseMailbox(c.env, address);
		return c.json({ address, released: true });
	});

	app.post("/shared-mailboxes", async (c) => {
		const parsed = RegisterSharedMailboxBody.safeParse(await c.req.json());
		const address = parsed.success
			? normalizeMailAddress(parsed.data.address)
			: null;
		if (!address) {
			return c.json({ error: "A valid mailbox address is required" }, 400);
		}
		const session = c.get("session")!;
		const access = dependencies.access(c.env);
		await access.requireMailboxAdministrator(session.sub);
		if (!(await dependencies.mailboxMetadataExists(c.env, address))) {
			return c.json({ error: "Mailbox metadata was not found" }, 404);
		}

		const mailbox = await access.registerSharedMailbox(session.sub, address);
		await dependencies.recordActivity?.(c.env, session.sub, mailbox.address, "Registered shared mailbox");
		return c.json(registeredMailboxMetadata(mailbox), 201);
	});

	app.get("/shared-mailboxes/:mailboxId/members", async (c) => {
		const session = c.get("session")!;
		const access = dependencies.access(c.env);
		const read = await access
			.listSharedMailboxMembers(session.sub, c.req.param("mailboxId")!)
			.then(
				(members) => ({ status: "success" as const, members }),
				(error: unknown) => ({ status: "failed" as const, error }),
			);
		await access.requireMailboxAdministrator(session.sub);
		if (read.status === "failed") throw read.error;
		return c.json({ members: read.members.map(memberMetadata) });
	});

	app.post("/shared-mailboxes/:mailboxId/members", async (c) => {
		const parsed = AddSharedMailboxMemberBody.safeParse(await c.req.json());
		if (!parsed.success) {
			return c.json({ error: "A valid userId is required" }, 400);
		}
		const session = c.get("session")!;
		const member = await dependencies
			.access(c.env)
			.addSharedMailboxMember(
				session.sub,
				c.req.param("mailboxId")!,
				parsed.data.userId,
			);
		await dependencies.recordActivity?.(c.env, session.sub, c.req.param("mailboxId")!, `Added ${member.email} to shared mailbox`);
		return c.json(memberMetadata(member), 201);
	});

	app.delete("/shared-mailboxes/:mailboxId/members/:userId", async (c) => {
		const session = c.get("session")!;
		const mailboxId = c.req.param("mailboxId")!;
		const userId = c.req.param("userId")!;
		await dependencies
			.access(c.env)
			.removeSharedMailboxMember(
				session.sub,
				mailboxId,
				userId,
			);
		await dependencies
			.revokeMemberSideEffects?.(c.env, mailboxId, userId);
		const member = await dependencies.memberEmail?.(c.env, userId);
		await dependencies.recordActivity?.(c.env, session.sub, mailboxId, member ? `Removed ${member} from shared mailbox` : "Removed shared mailbox member");
		return c.body(null, 204);
	});

	return app;
}

export const sharedMailboxAdminApp = createSharedMailboxAdminApp();
