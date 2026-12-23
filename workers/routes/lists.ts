import { type Context, Hono } from "hono";
import { z } from "zod";
import { isListName } from "../../shared/lists.ts";
import type { SessionClaims } from "../lib/auth.ts";
import { getMailboxStub } from "../lib/email-helpers.ts";
import { listStableLiveMailboxes } from "../lib/live-mailbox-authorization.ts";
import { readRowsPage } from "../lib/list-merge.ts";
import type { Env } from "../types.ts";
import { copiesReader, filesOf, searchPage, searchReader } from "../lib/search-merge.ts";
import { withHandlerNames } from "../lib/handler-names.ts";

type ListContext = { Bindings: Env; Variables: { session?: SessionClaims } };

/**
 * Every list a person reads, a page at a time, through the one engine. A list covers the person's own and shared
 * mailboxes (search, every mailbox they can open), or the one `?mailbox=` names when they may open it.
 */
export const listRoutes = new Hono<ListContext>();

async function mailboxesOf(c: Context<ListContext>) {
	const session = c.var.session!;
	const mailboxes = await listStableLiveMailboxes(c.env, session.sub, session.sessionVersion);
	const only = c.req.query("mailbox")?.toLowerCase();
	return {
		own: mailboxes.filter((mailbox) => mailbox.mine).map((mailbox) => mailbox.id),
		readable: mailboxes.map((mailbox) => mailbox.id),
		shown: only ? mailboxes.filter((mailbox) => mailbox.id === only).map((mailbox) => mailbox.id) : null,
	};
}

listRoutes.get("/api/v1/lists/:list", async (c) => {
	const session = c.var.session;
	if (!session) return c.json({ error: "Unauthorized" }, 401);
	const list = c.req.param("list");
	if (!isListName(list)) return c.json({ error: "No such list" }, 404);
	const asked = c.req.query("limit");
	const limit = asked ? Number(asked) : undefined;
	if (limit !== undefined && !Number.isInteger(limit)) return c.json({ error: "limit must be a whole number" }, 400);
	const { own, shown } = await mailboxesOf(c);
	if (shown?.length === 0) return c.json({ error: "Mailbox not found" }, 404);
	const page = await readRowsPage((mailboxId, requests) => getMailboxStub(c.env, mailboxId).readLists(mailboxId, requests), shown ?? own, list, {
		cursor: c.req.query("cursor"), limit, viewer: session.sub,
	});
	if (!page) return c.json({ error: "Invalid cursor" }, 400);
	return c.json({ ...page, items: await withHandlerNames(c.env, page.items) }, 200, { "cache-control": "no-store" });
});

/** A search over every mailbox the person can read, or the one `?mailbox=` names: a merged page of conversations or files. */
listRoutes.post("/api/v1/search", async (c) => {
	const session = c.var.session;
	if (!session) return c.json({ error: "Unauthorized" }, 401);
	const parsed = z.object({
		query: z.string().trim().min(1).max(500), timezone: z.string().trim().min(1).max(80),
		files: z.boolean().default(false), cursor: z.string().max(4000).nullish(),
	}).safeParse(await c.req.json().catch(() => null));
	if (!parsed.success) return c.json({ error: "query and timezone are required" }, 400);
	const { readable, shown } = await mailboxesOf(c);
	if (shown?.length === 0) return c.json({ error: "Mailbox not found" }, 404);
	const { query, timezone, files, cursor } = parsed.data;
	const read = searchReader(c.env, { actorUserId: session.sub, query, timezone, files, waitUntil: (work) => c.executionCtx.waitUntil(work) });
	const page = await searchPage(read, copiesReader(c.env), { mailboxes: shown ?? readable, query, cursor });
	if (!page) return c.json({ error: "Invalid cursor" }, 400);
	return c.json(files ? { ...page, items: await filesOf(c.env, page.items, page.filters) } : page, 200, { "cache-control": "no-store" });
});

/**
 * Block a sender for good in the person's own and shared mailboxes: their Inbox conversations go to Junk under the
 * request's batch; `decision: null` with the same batch is Undo, one command more.
 */
listRoutes.post("/api/v1/senders", async (c) => {
	const session = c.var.session;
	if (!session) return c.json({ error: "Unauthorized" }, 401);
	const parsed = z.object({
		address: z.string().trim().toLowerCase().email(),
		decision: z.literal("blocked").nullable(),
		batch: z.string().uuid(),
	}).safeParse(await c.req.json().catch(() => null));
	if (!parsed.success) return c.json({ error: "address, decision and batch are required" }, 400);
	const { address, decision, batch } = parsed.data;
	const { own } = await mailboxesOf(c);
	const mailboxes = await Promise.all(own.map(async (mailboxId) => [mailboxId, (await getMailboxStub(c.env, mailboxId).decideSender(address, decision, batch, { kind: "user", id: session.sub })).conversations]));
	return c.json({ batch, mailboxes: Object.fromEntries(mailboxes) });
});
