import { Hono } from "hono";
import { decodeMailboxChangeCursor, type FeedRequest, type MailboxFeed } from "../../shared/mailbox-change-feed.ts";
import type { SessionClaims } from "../lib/auth.ts";
import { getMailboxStub } from "../lib/email-helpers.ts";
import { listStableLiveMailboxes } from "../lib/live-mailbox-authorization.ts";
import type { Env } from "../types.ts";

export const feedRoutes = new Hono<{ Bindings: Env; Variables: { session?: SessionClaims } }>();

/**
 * The one feed a client polls: for every mailbox in its sidebar, what changed since its cursor, the counts
 * and outbox when anything did, and who else has a conversation open. The body carries this client's heartbeat.
 */
feedRoutes.post("/api/v1/changes", async (c) => {
	const session = c.var.session;
	if (!session) return c.json({ error: "Unauthorized" }, 401);
	const body = (await c.req.json().catch(() => null)) as FeedRequest | null;
	if (!body || typeof body.cursors !== "object" || body.cursors === null) return c.json({ error: "cursors is required" }, 400);
	try {
		for (const cursor of Object.values(body.cursors)) if (typeof cursor === "string") decodeMailboxChangeCursor(cursor);
	} catch {
		return c.json({ error: "A cursor is invalid" }, 400);
	}
	const mailboxes = await listStableLiveMailboxes(c.env, session.sub, session.sessionVersion);
	const heartbeat = body.presence ?? null;
	const entries = await Promise.all(
		mailboxes.map(async ({ id, type }): Promise<[string, MailboxFeed]> => {
			const cursor = body.cursors[id];
			const here = type === "SHARED" && heartbeat?.mailboxId === id && typeof heartbeat.conversationId === "string" && heartbeat.conversationId.length <= 700 ? heartbeat : null;
			return [
				id,
				await getMailboxStub(c.env, id).feed(typeof cursor === "string" ? cursor : null, {
					userId: session.sub,
					email: session.email,
					conversationId: here?.conversationId ?? null,
					state: here?.state === "replying" ? "replying" : "viewing",
				}),
			];
		}),
	);
	return c.json({ mailboxes: Object.fromEntries(entries) });
});
