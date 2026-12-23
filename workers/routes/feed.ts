import { Hono } from "hono";
import { decodeMailboxChangeCursor, type FeedRequest, type MailboxFeed, type TeammateActivity } from "../../shared/mailbox-change-feed.ts";
import type { SessionClaims } from "../lib/auth.ts";
import { getMailboxStub } from "../lib/email-helpers.ts";
import { listStableLiveMailboxes } from "../lib/live-mailbox-authorization.ts";
import type { Env } from "../types.ts";
import type { ActivityRow } from "../durableObject/events.ts";
import { teammateName } from "../lib/handler-names.ts";

export const feedRoutes = new Hono<{ Bindings: Env; Variables: { session?: SessionClaims } }>();

/** Teammates by user id, held ten minutes in this isolate: the feed is asked every few seconds. */
const people = new Map<string, { email: string; name: string; until: number }>();

async function withNames(env: Env, rows: ActivityRow[]): Promise<TeammateActivity[]> {
	const missing = [...new Set(rows.map((row) => row.userId))].filter((id) => (people.get(id)?.until ?? 0) < Date.now());
	if (missing.length) {
		const { results } = await env.DB.prepare(`SELECT id, email, mailbox_address FROM users WHERE id IN (${missing.map(() => "?").join(", ")})`)
			.bind(...missing).all<{ id: string; email: string; mailbox_address: string }>();
		await Promise.all(results.map(async (user) => people.set(user.id, { email: user.email, name: await teammateName(env, user), until: Date.now() + 10 * 60_000 })));
	}
	return rows.flatMap(({ userId, ...row }) => {
		const person = people.get(userId);
		return person ? [{ ...row, email: person.email, name: person.name }] : [];
	});
}

/**
 * The one feed a client polls: for every mailbox in its sidebar, what changed since its cursor (with the
 * operations that moved), and who else has a conversation open. The body carries this client's heartbeat.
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
		mailboxes.map(async ({ id, type, mine }): Promise<[string, MailboxFeed]> => {
			const cursor = body.cursors[id];
			const here = type === "SHARED" && heartbeat?.mailboxId === id && typeof heartbeat.conversationId === "string" && heartbeat.conversationId.length <= 700 ? heartbeat : null;
			return [
				id,
				await getMailboxStub(c.env, id).feed(typeof cursor === "string" ? cursor : null, {
					userId: session.sub,
					email: session.email,
					conversationId: here?.conversationId ?? null,
					state: here?.state === "replying" ? "replying" : "viewing",
				}, type === "SHARED" ? { activity: typeof body.activity?.[id] === "string" ? body.activity[id] : null } : null, mine === 1).then(async ({ activity, ...feed }) => ({
					...feed,
					...(activity ? { activity: { version: activity.version, entries: await withNames(c.env, activity.rows) } } : {}),
				})),
			];
		}),
	);
	return c.json({ mailboxes: Object.fromEntries(entries) });
});
