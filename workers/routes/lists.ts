import { type Context, Hono } from "hono";
import { z } from "zod";
import { isListName, type ListName } from "../../shared/lists.ts";
import type { SessionClaims } from "../lib/auth.ts";
import { getMailboxStub } from "../lib/email-helpers.ts";
import { listStableLiveMailboxes } from "../lib/live-mailbox-authorization.ts";
import { readGroupsPage, readRowsPage, type Judged, type ReadMailbox, type RowsPage, withJudgedSenders } from "../lib/list-merge.ts";
import type { ListAnswer, ListRequest } from "../durableObject/list-engine.ts";
import type { Env } from "../types.ts";
import { copiesReader, filesOf, searchPage, searchReader } from "../lib/search-merge.ts";
import { withHandlerNames } from "../lib/handler-names.ts";

type ListContext = { Bindings: Env; Variables: { session?: SessionClaims } };

/**
 * Every list a person reads, through the one engine: `/api/v1/lists/:list` for a page of any list, `/api/v1/inbox` for
 * the first page of each Inbox section in one round trip. A list covers the person's own mailboxes (Later, and search,
 * every mailbox they can open), or the one `?mailbox=` names when they may open it. Whether a sender is new is answered
 * across all of their own mailboxes.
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

/** Each mailbox is read once per round, however many lists ask: requests made in the same tick go out as one call. */
function batchedReader(env: Env): ReadMailbox {
	const waiting = new Map<string, { requests: ListRequest[]; answers: Promise<ListAnswer[]> | null }>();
	return (mailboxId, requests) => {
		let batch = waiting.get(mailboxId);
		if (!batch) {
			const fresh = { requests: [] as ListRequest[], answers: null as Promise<ListAnswer[]> | null };
			fresh.answers = Promise.resolve().then(() => {
				waiting.delete(mailboxId);
				return getMailboxStub(env, mailboxId).readLists(mailboxId, fresh.requests);
			});
			waiting.set(mailboxId, fresh);
			batch = fresh;
		}
		const from = batch.requests.length;
		batch.requests.push(...requests);
		return batch.answers!.then((answers) => answers.slice(from, from + requests.length));
	};
}

const named = async (env: Env, page: RowsPage) => ({ ...page, items: await withHandlerNames(env, page.items) });

listRoutes.get("/api/v1/inbox", async (c) => {
	if (!c.var.session) return c.json({ error: "Unauthorized" }, 401);
	const { own, shown } = await mailboxesOf(c);
	if (shown?.length === 0) return c.json({ error: "Mailbox not found" }, 404);
	const mailboxes = shown ?? own;
	const read = batchedReader(c.env);
	const limit = Number(c.req.query("limit")) || undefined;
	const [needsYou, waiting, newSenders, senders] = await withJudgedSenders(read, mailboxes, own, (judged) => Promise.all([
		readRowsPage(read, mailboxes, "needs-you", { limit, judged }),
		readRowsPage(read, mailboxes, "waiting", { limit }),
		readRowsPage(read, mailboxes, "new-senders", { limit, judged }),
		readGroupsPage(read, mailboxes, { limit, judged }),
	]));
	return c.json({
		"needs-you": await named(c.env, needsYou!), waiting: await named(c.env, waiting!), "new-senders": await named(c.env, newSenders!), senders: senders!,
	}, 200, { "cache-control": "no-store" });
});

/** Everything Else's sender lines, a page at a time. */
listRoutes.get("/api/v1/lists/everything-else/senders", async (c) => {
	if (!c.var.session) return c.json({ error: "Unauthorized" }, 401);
	const { own, shown } = await mailboxesOf(c);
	if (shown?.length === 0) return c.json({ error: "Mailbox not found" }, 404);
	const read = batchedReader(c.env);
	const mailboxes = shown ?? own;
	const page = await withJudgedSenders(read, mailboxes, own, (judged) =>
		readGroupsPage(read, mailboxes, { cursor: c.req.query("cursor"), limit: Number(c.req.query("limit")) || undefined, judged }));
	return page ? c.json(page, 200, { "cache-control": "no-store" }) : c.json({ error: "Invalid cursor" }, 400);
});

/** The lists a sender moves between once the person's mailboxes judge them together. */
const NEW_SENDER_LISTS = new Set<ListName>(["needs-you", "new-senders", "everything-else"]);

/** A page of one list; `group` narrows Everything Else to one sender's line. */
listRoutes.get("/api/v1/lists/:list", async (c) => {
	const session = c.var.session;
	if (!session) return c.json({ error: "Unauthorized" }, 401);
	const list = c.req.param("list");
	if (!isListName(list)) return c.json({ error: "No such list" }, 404);
	const { own, readable, shown } = await mailboxesOf(c);
	if (shown?.length === 0) return c.json({ error: "Mailbox not found" }, 404);
	const read = batchedReader(c.env);
	const mailboxes = shown ?? (list === "later" ? readable : own);
	const page = (judged?: Judged) => readRowsPage(read, mailboxes, list, {
		cursor: c.req.query("cursor"), limit: Number(c.req.query("limit")) || undefined, group: c.req.query("group") || undefined, viewer: session.sub, judged,
	});
	const answer = NEW_SENDER_LISTS.has(list) ? await withJudgedSenders(read, mailboxes, own, page) : await page();
	return answer ? c.json(await named(c.env, answer), 200, { "cache-control": "no-store" }) : c.json({ error: "Invalid cursor" }, 400);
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
 * Allow or Block a new sender, once and for good, in every mailbox the person owns. Block puts their Inbox
 * conversations in Junk under the request's batch; `decision: null` with the same batch is Undo, one command more.
 */
listRoutes.post("/api/v1/senders", async (c) => {
	const session = c.var.session;
	if (!session) return c.json({ error: "Unauthorized" }, 401);
	const parsed = z.object({
		address: z.string().trim().toLowerCase().email(),
		decision: z.enum(["allowed", "blocked"]).nullable(),
		batch: z.string().uuid(),
	}).safeParse(await c.req.json().catch(() => null));
	if (!parsed.success) return c.json({ error: "address, decision and batch are required" }, 400);
	const { address, decision, batch } = parsed.data;
	const { own } = await mailboxesOf(c);
	await Promise.all(own.map((mailboxId) => getMailboxStub(c.env, mailboxId).decideSender(address, decision, batch, { kind: "user", id: session.sub })));
	return c.json({ batch });
});
