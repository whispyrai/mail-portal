import { Hono } from "hono";
import type { LaterItem } from "../../shared/conversation.ts";
import type { SessionClaims } from "../lib/auth.ts";
import { getMailboxStub } from "../lib/email-helpers.ts";
import { listStableLiveMailboxes } from "../lib/live-mailbox-authorization.ts";
import { decodeCursor, encodeCursor, pageLimit } from "./mail-lists.ts";
import type { Env } from "../types.ts";

type LaterContext = { Bindings: Env; Variables: { session?: SessionClaims } };

export const laterRoutes = new Hono<LaterContext>();

/** Later across every mailbox in the sidebar, soonest first, one page at a time. Setting and clearing Later are commands. */
laterRoutes.get("/api/v1/later", async (c) => {
	const session = c.var.session;
	if (!session) return c.json({ error: "Unauthorized" }, 401);
	const limit = pageLimit(c.req.query("limit"));
	const cursor = decodeCursor(c.req.query("cursor"));
	if (c.req.query("cursor") && !cursor) return c.json({ error: "Invalid cursor" }, 400);
	const mailboxes = await listStableLiveMailboxes(c.env, session.sub, session.sessionVersion);
	const lists = await Promise.all(mailboxes.map(({ id }) => getMailboxStub(c.env, id).listLater(id, {
		until: cursor?.at ?? "",
		ties: !cursor || id >= cursor.m,
		after: cursor && id === cursor.m ? cursor.c : "",
		limit: limit + 1,
	})));
	const merged: LaterItem[] = lists.flat().sort((a, b) =>
		a.until.localeCompare(b.until) || a.mailboxId.localeCompare(b.mailboxId) || a.conversationId.localeCompare(b.conversationId));
	const items = merged.slice(0, limit);
	const last = items.at(-1);
	return c.json({ items, nextCursor: merged.length > limit && last ? encodeCursor({ at: last.until, m: last.mailboxId, c: last.conversationId }) : null });
});
