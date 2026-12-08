import { Hono } from "hono";
import type { LaterItem } from "../../shared/conversation.ts";
import { actorFromSession } from "../lib/activity.ts";
import type { SessionClaims } from "../lib/auth.ts";
import { getMailboxStub } from "../lib/email-helpers.ts";
import type { LegacyReminder } from "../lib/later.ts";
import { listStableLiveMailboxes } from "../lib/live-mailbox-authorization.ts";
import { SnoozeValidationError } from "../lib/snooze.ts";
import { decodeCursor, encodeCursor, pageLimit } from "./mail-lists.ts";
import type { Env } from "../types.ts";
import type { MailboxDO } from "../durableObject/index.ts";

type LaterContext = {
	Bindings: Env;
	Variables: { session?: SessionClaims; mailboxStub?: DurableObjectStub<MailboxDO> };
};

/** Move the mailbox's still-active D1 follow-up reminders into Later, once. */
async function importLegacyReminders(env: Env, mailboxId: string) {
	const { results } = await env.DB.prepare(
		`SELECT id, owner_user_id AS ownerUserId, conversation_key AS conversationKey,
		        baseline_message_date AS baselineMessageDate, remind_at AS remindAt, created_at AS createdAt
		 FROM follow_up_reminders WHERE mailbox_address = ? AND state = 'active'`,
	)
		.bind(mailboxId)
		.all<LegacyReminder>();
	if (!results.length) return;
	await getMailboxStub(env, mailboxId).importLegacyReminders(results);
	const now = Date.now();
	await env.DB.batch(
		results.map((reminder) =>
			env.DB.prepare(
				`UPDATE follow_up_reminders SET state = 'completed', resolution_reason = 'manual',
				        resolved_at = ?2, updated_at = ?2, version = version + 1
				 WHERE id = ?1 AND state = 'active'`,
			).bind(reminder.id, now),
		),
	);
}

export const laterRoutes = new Hono<LaterContext>();

laterRoutes.onError((error, c) => {
	if (error instanceof SnoozeValidationError) {
		return c.json({ error: error.message, code: "invalid_later" }, 400);
	}
	throw error;
});

function mutation(result: { status: string; affectedCount: number }, c: { json: (body: unknown, status?: 200 | 404 | 409) => Response }) {
	if (result.status === "later" || result.status === "cleared") return c.json(result);
	return c.json({ error: "Later could not be changed", code: result.status }, result.status === "not_found" ? 404 : 409);
}

laterRoutes.post("/api/v1/mailboxes/:mailboxId/later", async (c) =>
	mutation(await c.var.mailboxStub!.setLater(await c.req.json().catch(() => null), actorFromSession(c.var.session)), c),
);

laterRoutes.post("/api/v1/mailboxes/:mailboxId/later/clear", async (c) => {
	const body = (await c.req.json().catch(() => null)) as { conversationId?: unknown } | null;
	if (typeof body?.conversationId !== "string" || !body.conversationId) {
		throw new SnoozeValidationError("conversationId is required");
	}
	return mutation(await c.var.mailboxStub!.clearLater(body.conversationId, actorFromSession(c.var.session)), c);
});

/** Later across every mailbox in the sidebar: due first, then soonest, one page at a time. */
laterRoutes.get("/api/v1/later", async (c) => {
	const session = c.var.session;
	if (!session) return c.json({ error: "Unauthorized" }, 401);
	const limit = pageLimit(c.req.query("limit"));
	const cursor = decodeCursor(c.req.query("cursor"));
	if (c.req.query("cursor") && !cursor) return c.json({ error: "Invalid cursor" }, 400);
	const mailboxes = await listStableLiveMailboxes(c.env, session.sub, session.sessionVersion);
	const lists = await Promise.all(
		mailboxes.map(async ({ id }) => {
			if (!cursor) await importLegacyReminders(c.env, id);
			return getMailboxStub(c.env, id).listLater(id, {
				due: cursor ? Boolean(cursor.d) : null,
				until: cursor?.at ?? "",
				ties: !cursor || id >= cursor.m,
				after: cursor && id === cursor.m ? cursor.c : "",
				limit: limit + 1,
			});
		}),
	);
	const merged: LaterItem[] = lists
		.flat()
		.sort((a, b) => Number(b.state === "due") - Number(a.state === "due") || a.until.localeCompare(b.until)
			|| a.mailboxId.localeCompare(b.mailboxId) || a.conversationId.localeCompare(b.conversationId));
	const items = merged.slice(0, limit);
	const last = items.at(-1);
	return c.json({
		items,
		nextCursor: merged.length > limit && last ? encodeCursor({ d: last.state === "due", at: last.until, m: last.mailboxId, c: last.conversationId }) : null,
	});
});
