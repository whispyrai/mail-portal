import { Hono, type Context } from "hono";
import { z } from "zod";
import {
	NOTIFICATION_SCOPES,
	THEMES,
	type AccountErrorCode,
	type AccountPasskey,
	type AccountResponse,
	type ChangePasswordRequest,
	type UpdateNotificationScopeRequest,
	type UpdatePreferencesRequest,
} from "../../shared/account.ts";
import { requireAgentConnectionReconciliation } from "../lib/agent-connection-revocation-outbox.ts";
import {
	buildSessionCookie,
	cookieDomainFor,
	hashPassword,
	signSession,
	verifyPassword,
} from "../lib/auth.ts";
import type { MailboxContext } from "../lib/mailbox.ts";
import {
	readNotificationScope,
	readUserPreferences,
	writeNotificationScope,
	writeUserPreferences,
} from "../lib/user-preferences.ts";
import { setUserPassword } from "../lib/users.ts";
import type { Env } from "../types.ts";

type Ctx = Context<MailboxContext>;

export type AccountDependencies = {
	reconcileAgentConnections: (env: Env, userId: string) => Promise<void>;
};

const HH_MM = /^([01]\d|2[0-3]):[0-5]\d$/;

const QuietHoursBody = z
	.object({
		start: z.string().regex(HH_MM),
		end: z.string().regex(HH_MM),
		timeZone: z.string().refine((timeZone) => {
			try {
				new Intl.DateTimeFormat("en", { timeZone });
				return true;
			} catch {
				return false;
			}
		}),
	})
	.refine((quiet) => quiet.start !== quiet.end);

const PreferencesBody: z.ZodType<UpdatePreferencesRequest> = z.object({
	theme: z.enum(THEMES).optional(),
	quietHours: QuietHoursBody.nullable().optional(),
});

const PasswordBody: z.ZodType<ChangePasswordRequest> = z.object({
	currentPassword: z.string().min(1).max(1_024),
	newPassword: z.string().min(1).max(1_024),
});

const ScopeBody: z.ZodType<UpdateNotificationScopeRequest> = z.object({
	subscriptionId: z.string().min(1).max(200),
	scope: z.enum(NOTIFICATION_SCOPES),
});

const productionDependencies: AccountDependencies = {
	reconcileAgentConnections: (env, userId) =>
		requireAgentConnectionReconciliation(env, { userId, scope: "ACTOR" }),
};

/**
 * Keep this browser signed in on the generation just started. The session object is the
 * one the auth gate holds, so its sliding renewal re-signs the same generation.
 */
async function continueSession(c: Ctx, sessionVersion: number): Promise<void> {
	const session = Object.assign(c.var.session!, { sessionVersion });
	const url = new URL(c.req.url);
	c.header(
		"Set-Cookie",
		buildSessionCookie(await signSession(session, c.env.JWT_SECRET), {
			secure: url.protocol === "https:",
			domain: cookieDomainFor(c.req.header("host") || url.host, c.env.DOMAINS),
		}),
	);
}

export function createAccountRoutes(deps: AccountDependencies = productionDependencies) {
	const app = new Hono<MailboxContext>();
	const fail = (c: Ctx, status: 400 | 403 | 404 | 409, code: AccountErrorCode, error: string) =>
		c.json({ error, code }, status);

	app.get("/api/v1/account", async (c) => {
		const session = c.var.session!;
		const [preferences, passkeys] = await Promise.all([
			readUserPreferences(c.env.DB, session.sub),
			c.env.DB.prepare(
				`SELECT id, created_at AS createdAt FROM passkeys
				 WHERE user_id = ? AND session_version = ? ORDER BY created_at DESC`,
			)
				.bind(session.sub, session.sessionVersion ?? 1)
				.all<AccountPasskey>(),
		]);
		return c.json<AccountResponse>({ preferences, passkeys: passkeys.results });
	});

	app.put("/api/v1/account/preferences", async (c) => {
		const parsed = PreferencesBody.safeParse(await c.req.json().catch(() => null));
		if (!parsed.success) return fail(c, 400, "INVALID", "Theme or quiet hours are invalid");
		const userId = c.var.session!.sub;
		const current = await readUserPreferences(c.env.DB, userId);
		const next = {
			theme: parsed.data.theme ?? current.theme,
			quietHours: parsed.data.quietHours === undefined ? current.quietHours : parsed.data.quietHours,
		};
		await writeUserPreferences(c.env.DB, userId, next);
		return c.json(next);
	});

	app.post("/api/v1/account/password", async (c) => {
		const parsed = PasswordBody.safeParse(await c.req.json().catch(() => null));
		if (!parsed.success) return fail(c, 400, "INVALID", "Current and new password are required");
		const userId = c.var.session!.sub;
		const user = await c.env.DB.prepare(
			"SELECT password_hash, password_salt, session_version FROM users WHERE id = ?",
		)
			.bind(userId)
			.first<{ password_hash: string; password_salt: string; session_version: number }>();
		if (
			!user ||
			!(await verifyPassword(parsed.data.currentPassword, user.password_salt, user.password_hash, c.env.JWT_SECRET))
		) {
			return fail(c, 403, "WRONG_PASSWORD", "The current password is wrong");
		}
		const { hash, salt } = await hashPassword(parsed.data.newPassword, c.env.JWT_SECRET);
		await setUserPassword(c.env, userId, hash, salt);
		await deps.reconcileAgentConnections(c.env, userId);
		await continueSession(c, user.session_version + 1);
		return c.body(null, 204);
	});

	app.post("/api/v1/account/sign-out-others", async (c) => {
		const session = c.var.session!;
		const current = session.sessionVersion ?? 1;
		const result = await c.env.DB.prepare(
			`UPDATE users SET session_version = session_version + 1, updated_at = ?
			 WHERE id = ? AND session_version = ?`,
		)
			.bind(Date.now(), session.sub, current)
			.run();
		if (result.meta.changes !== 1) return c.json({ error: "Unauthorized" }, 401);
		await deps.reconcileAgentConnections(c.env, session.sub);
		await continueSession(c, current + 1);
		return c.body(null, 204);
	});

	app.delete("/api/v1/account/passkeys/:id", async (c) => {
		const result = await c.env.DB.prepare("DELETE FROM passkeys WHERE id = ? AND user_id = ?")
			.bind(c.req.param("id"), c.var.session!.sub)
			.run();
		if (result.meta.changes !== 1) return fail(c, 404, "NOT_FOUND", "Passkey not found");
		return c.body(null, 204);
	});

	app.get("/api/v1/mailboxes/:mailboxId/notification-scope", async (c) => {
		const subscriptionId = c.req.query("subscriptionId");
		if (!subscriptionId) return fail(c, 400, "INVALID", "subscriptionId is required");
		const scope = await readNotificationScope(c.env.DB, {
			userId: c.var.session!.sub,
			mailboxId: c.var.authorizedMailboxId,
			subscriptionId,
		});
		return c.json({ subscriptionId, scope });
	});

	app.put("/api/v1/mailboxes/:mailboxId/notification-scope", async (c) => {
		const parsed = ScopeBody.safeParse(await c.req.json().catch(() => null));
		if (!parsed.success) return fail(c, 400, "INVALID", "subscriptionId and scope are required");
		const { subscriptionId, scope } = parsed.data;
		await writeNotificationScope(
			c.env.DB,
			{ userId: c.var.session!.sub, mailboxId: c.var.authorizedMailboxId, subscriptionId },
			scope,
		);
		return c.json({ subscriptionId, scope });
	});

	return app;
}

export const accountRoutes = createAccountRoutes();
