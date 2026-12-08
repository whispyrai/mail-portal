import { Hono } from "hono";
import { isMailCategory, type ConversationListRow, type CrossMailboxRow, type MailCategory } from "../../shared/conversation.ts";
import type { SessionClaims } from "../lib/auth.ts";
import { getMailboxStub } from "../lib/email-helpers.ts";
import { listStableLiveMailboxes } from "../lib/live-mailbox-authorization.ts";
import type { MailboxDO } from "../durableObject/index.ts";
import type { Env } from "../types.ts";

type ListContext = {
	Bindings: Env;
	Variables: { session?: SessionClaims; mailboxStub?: DurableObjectStub<MailboxDO> };
};

/** All Inboxes reads at most this many mailboxes; past it the list is the newest of the first ones in the sidebar. */
const MAX_MAILBOXES = 50;

/** Where a cross-mailbox page ended: the sort time, the mailbox and conversation of its last row, and for Later whether it was due. */
export type Cursor = { at: string; m: string; c: string; d?: boolean };

export const encodeCursor = (cursor: Cursor) => btoa(JSON.stringify(cursor)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export function decodeCursor(value: string | undefined): Cursor | null {
	if (!value) return null;
	try {
		const parsed = JSON.parse(atob(value.replace(/-/g, "+").replace(/_/g, "/")));
		return typeof parsed.at === "string" && typeof parsed.m === "string" && typeof parsed.c === "string" && (parsed.d === undefined || typeof parsed.d === "boolean") ? parsed : null;
	} catch {
		return null;
	}
}

/**
 * The page size a cross-mailbox list was asked for. Each mailbox is asked for one more row so a next page is
 * known, and a mailbox reads at most 100 (its row query binds one variable per row, 100 at most).
 */
export const pageLimit = (value: string | undefined) => Math.min(Math.max(Number(value) || 50, 1), 99);

/** Fill in who handled each conversation last, by name. */
export async function withHandlerNames<T extends Pick<ConversationListRow, "last_handled_by">>(env: Env, rows: T[]): Promise<(T & { last_handled_name?: string | null })[]> {
	const ids = [...new Set(rows.flatMap((row) => (row.last_handled_by ? [row.last_handled_by] : [])))];
	if (!ids.length) return rows;
	const { results } = await env.DB.prepare(
		`SELECT id, email, mailbox_address FROM users WHERE id IN (${ids.map(() => "?").join(", ")})`,
	)
		.bind(...ids)
		.all<{ id: string; email: string; mailbox_address: string }>();
	const names = new Map(
		await Promise.all(
			results.map(async (user) => {
				const settings = await env.BUCKET.get(`mailboxes/${user.mailbox_address}.json`).then((object) => object?.json<{ fromName?: string }>());
				return [user.id, settings?.fromName?.trim() || user.email] as const;
			}),
		),
	);
	return rows.map((row) => ({ ...row, last_handled_name: row.last_handled_by ? (names.get(row.last_handled_by) ?? null) : null }));
}

async function sidebarMailboxes(env: Env, session: SessionClaims) {
	return (await listStableLiveMailboxes(env, session.sub, session.sessionVersion)).slice(0, MAX_MAILBOXES).map((mailbox) => mailbox.id);
}

/** Newest first across mailboxes; equal times order by mailbox, then conversation. */
const newestFirst = (a: CrossMailboxRow, b: CrossMailboxRow) =>
	b.latest_at.localeCompare(a.latest_at) || a.mailboxId.localeCompare(b.mailboxId) || a.conversation_id.localeCompare(b.conversation_id);

export const mailListRoutes = new Hono<ListContext>();

/** All Inboxes: one paged list over every mailbox in the sidebar, with the tab's counts. */
mailListRoutes.get("/api/v1/inbox", async (c) => {
	const session = c.var.session;
	if (!session) return c.json({ error: "Unauthorized" }, 401);
	const rawCategory = c.req.query("category");
	if (rawCategory !== undefined && !isMailCategory(rawCategory)) return c.json({ error: "Unknown category" }, 400);
	const category: MailCategory | null = rawCategory ?? null;
	const limit = pageLimit(c.req.query("limit"));
	const cursor = decodeCursor(c.req.query("cursor"));
	if (c.req.query("cursor") && !cursor) return c.json({ error: "Invalid cursor" }, 400);
	const mailboxes = await sidebarMailboxes(c.env, session);
	const pages = await Promise.all(
		mailboxes.map(async (mailboxId) => {
			const stub = getMailboxStub(c.env, mailboxId);
			const [rows, counts] = await Promise.all([
				stub.getInboxPage({
					category,
					at: cursor?.at ?? null,
					ties: !cursor || mailboxId >= cursor.m,
					after: cursor && mailboxId === cursor.m ? cursor.c : "",
					limit: limit + 1,
				}),
				stub.getCategoryCounts("inbox"),
			]);
			return { rows: rows.map((row) => ({ ...(row as CrossMailboxRow), mailboxId })), counts };
		}),
	);
	const merged = pages.flatMap((page) => page.rows).sort(newestFirst);
	const items = await withHandlerNames(c.env, merged.slice(0, limit));
	const last = items.at(-1);
	const counts = { people: { conversations: 0, unread: 0 }, updates: { conversations: 0, unread: 0 } };
	for (const { counts: mailbox } of pages) {
		for (const tab of ["people", "updates"] as const) {
			counts[tab].conversations += mailbox[tab].conversations;
			counts[tab].unread += mailbox[tab].unread;
		}
	}
	return c.json({
		items,
		counts,
		nextCursor: merged.length > limit && last ? encodeCursor({ at: last.latest_at, m: last.mailboxId, c: last.conversation_id }) : null,
	});
});

/** Follow Up across every mailbox in the sidebar, newest first, one page at a time. */
mailListRoutes.get("/api/v1/follow-up", async (c) => {
	const session = c.var.session;
	if (!session) return c.json({ error: "Unauthorized" }, 401);
	const limit = pageLimit(c.req.query("limit"));
	const cursor = decodeCursor(c.req.query("cursor"));
	if (c.req.query("cursor") && !cursor) return c.json({ error: "Invalid cursor" }, 400);
	const mailboxes = await sidebarMailboxes(c.env, session);
	const lists = await Promise.all(
		mailboxes.map(async (mailboxId) =>
			(await getMailboxStub(c.env, mailboxId).listFollowUp({
				at: cursor?.at ?? null,
				ties: !cursor || mailboxId >= cursor.m,
				after: cursor && mailboxId === cursor.m ? cursor.c : "",
				limit: limit + 1,
			})).map((row) => ({ ...(row as CrossMailboxRow), mailboxId })),
		),
	);
	const merged = lists.flat().sort(newestFirst);
	const items = await withHandlerNames(c.env, merged.slice(0, limit));
	const last = items.at(-1);
	return c.json({
		items,
		nextCursor: merged.length > limit && last ? encodeCursor({ at: last.latest_at, m: last.mailboxId, c: last.conversation_id }) : null,
	});
});

mailListRoutes.post("/api/v1/mailboxes/:mailboxId/follow-up/dismiss", async (c) => {
	const body = (await c.req.json().catch(() => null)) as { conversationId?: unknown } | null;
	if (typeof body?.conversationId !== "string" || !body.conversationId) return c.json({ error: "conversationId is required" }, 400);
	return (await c.var.mailboxStub!.dismissFollowUp(body.conversationId))
		? c.json({ dismissed: true })
		: c.json({ error: "Conversation not found" }, 404);
});

/** Why a sent message failed and what to do, for Fix and resend; 404 when it did not fail. */
mailListRoutes.get("/api/v1/mailboxes/:mailboxId/emails/:emailId/delivery-failure", async (c) => {
	const failure = await c.var.mailboxStub!.getDeliveryFailure(c.req.param("emailId"));
	return failure ? c.json({ failure }) : c.json({ error: "This message did not fail" }, 404);
});
