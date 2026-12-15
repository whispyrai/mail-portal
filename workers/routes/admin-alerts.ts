import { Hono, type Context } from "hono";
import type { SessionClaims } from "../lib/auth.ts";
import { listAlerts, resolveAlert } from "../lib/admin-alerts.ts";
import { MailboxAccessError, mailboxAccess } from "../lib/mailbox-access.ts";
import type { Env } from "../types.ts";

type AdminContext = { Bindings: Env; Variables: { session?: SessionClaims } };

/** The signed-in admin's id, or null for anyone else. */
export async function adminId(c: Context<AdminContext>): Promise<string | null> {
	const session = c.var.session;
	if (!session) return null;
	try {
		await mailboxAccess(c.env).requireMailboxAdministrator(session.sub);
		return session.sub;
	} catch (error) {
		if (error instanceof MailboxAccessError) return null;
		throw error;
	}
}

export const adminAlertRoutes = new Hono<AdminContext>();

adminAlertRoutes.get("/api/v1/admin/alerts", async (c) => {
	if (!(await adminId(c))) return c.json({ error: "Forbidden" }, 403);
	return c.json({ alerts: await listAlerts(c.env, c.req.query("status") === "resolved" ? "resolved" : "open") });
});

adminAlertRoutes.post("/api/v1/admin/alerts/:id/resolve", async (c) => {
	const admin = await adminId(c);
	if (!admin) return c.json({ error: "Forbidden" }, 403);
	return (await resolveAlert(c.env, c.req.param("id"), admin))
		? c.json({ resolved: true })
		: c.json({ error: "No open alert with that id" }, 404);
});
