import { Hono } from "hono";
import { z } from "zod";
import type { CrossMailboxRow, InboxBundle, InboxSections } from "../../shared/conversation.ts";
import type { SessionClaims } from "../lib/auth.ts";
import { getMailboxStub } from "../lib/email-helpers.ts";
import { sections } from "../lib/inbox-sections.ts";
import { listStableLiveMailboxes } from "../lib/live-mailbox-authorization.ts";
import type { Env } from "../types.ts";
import { onceEach, waitingPage, withHandlerNames } from "./mail-lists.ts";

type InboxContext = { Bindings: Env; Variables: { session?: SessionClaims } };
type Ref = InboxBundle["items"][number];

const MAX_MAILBOXES = 50;
/** Waiting on them rows sent with the Inbox; the rest come a page at a time from /api/v1/waiting. */
const WAITING_ROWS = 99;

/** The person's own mailboxes, or the one they asked for when they may open it (an admin's team switcher). */
async function inboxMailboxes(env: Env, session: SessionClaims, only?: string) {
	const mailboxes = await listStableLiveMailboxes(env, session.sub, session.sessionVersion);
	const own = mailboxes.filter((mailbox) => mailbox.mine).slice(0, MAX_MAILBOXES).map((mailbox) => mailbox.id);
	if (!only) return { own, shown: own };
	const match = mailboxes.find((mailbox) => mailbox.id === only.toLowerCase());
	return { own: match ? [...new Set([...own, match.id])] : own, shown: match ? [match.id] : [] };
}

/** Full rows for these conversations, in the order given. */
async function rowsFor(env: Env, refs: Ref[]): Promise<CrossMailboxRow[]> {
	const byMailbox = new Map<string, Ref[]>();
	for (const ref of refs) byMailbox.set(ref.mailboxId, [...(byMailbox.get(ref.mailboxId) ?? []), ref]);
	const rows = (await Promise.all([...byMailbox].map(async ([mailboxId, list]) =>
		(await getMailboxStub(env, mailboxId).getInboxRows(list.map((ref) => ref.conversationId)))
			.map((row) => ({ ...row, mailboxId }) as CrossMailboxRow)))).flat();
	const found = new Map(rows.map((row) => [`${row.mailboxId}\n${row.conversation_id}`, row]));
	return withHandlerNames(env, refs.flatMap((ref) => found.get(`${ref.mailboxId}\n${ref.conversationId}`) ?? []));
}

export const inboxRoutes = new Hono<InboxContext>();

/** The sections of the one Inbox list; `mailbox` narrows it to one mailbox. */
inboxRoutes.get("/api/v1/inbox", async (c) => {
	const session = c.var.session;
	if (!session) return c.json({ error: "Unauthorized" }, 401);
	const { own, shown } = await inboxMailboxes(c.env, session, c.req.query("mailbox"));
	if (!shown.length) return c.json({ error: "Mailbox not found" }, 404);
	const [facts, waitingRows, waitingCounts] = await Promise.all([
		Promise.all(own.map(async (mailboxId) => ({ mailboxId, ...(await getMailboxStub(c.env, mailboxId).getInboxFacts(mailboxId)) }))),
		waitingPage(c.env, shown.map((id) => ({ id })), (name) => (name === "limit" ? String(WAITING_ROWS) : undefined)),
		Promise.all(shown.map((id) => getMailboxStub(c.env, id).countWaiting())),
	]);
	const waiting = waitingRows?.items ?? [];
	const { needsYou, newSenders, bundles, urgent } = sections(
		facts.flatMap(({ mailboxId, people }) => people.map((fact) => ({ ...fact, mailboxId }))),
		facts.flatMap(({ mailboxId, machine }) => machine.map((row) => ({ ...row, mailboxId }))),
		new Set(shown),
		new Set(waiting.map((row) => `${row.mailboxId}\n${row.conversation_id}`)),
	);
	const [needsRows, newRows] = await Promise.all([rowsFor(c.env, needsYou), rowsFor(c.env, newSenders)]);
	const urgentKeys = new Set(urgent.map((ref) => `${ref.mailboxId}\n${ref.conversationId}`));
	const sectionsBody: InboxSections = {
		needsYou: onceEach(needsRows).map((row) => (urgentKeys.has(`${row.mailboxId}\n${row.conversation_id}`) ? { ...row, urgent: true } : row)),
		waiting,
		waitingTotal: waitingCounts.reduce((sum, count) => sum + count, 0),
		waitingNext: waitingRows?.nextCursor ?? null,
		newSenders: newRows,
		bundles: await namePeopleBundles(c.env, bundles),
	};
	return c.json(sectionsBody, 200, { "cache-control": "no-store" });
});

/** A person's line in Everything else reads with their name, taken from their newest conversation. */
async function namePeopleBundles(env: Env, bundles: InboxBundle[]) {
	const unnamed = bundles.filter((bundle) => !bundle.name);
	const rows = await rowsFor(env, unnamed.map((bundle) => bundle.items[0]!));
	const named = new Map(rows.map((row) => [row.sender?.toLowerCase(), row]));
	for (const bundle of unnamed) {
		const row = named.get(bundle.address);
		bundle.name = row?.sender_name || bundle.address;
		bundle.subject = row?.subject ?? null;
	}
	return bundles;
}

/** Full rows for the conversations of an opened sender line. */
inboxRoutes.post("/api/v1/inbox/rows", async (c) => {
	const session = c.var.session;
	if (!session) return c.json({ error: "Unauthorized" }, 401);
	const parsed = z.object({ items: z.array(z.object({ mailboxId: z.string(), conversationId: z.string(), emailId: z.string() })).max(100) }).safeParse(await c.req.json().catch(() => null));
	if (!parsed.success) return c.json({ error: "items are required" }, 400);
	const { own } = await inboxMailboxes(c.env, session);
	const mailboxes = await listStableLiveMailboxes(c.env, session.sub, session.sessionVersion);
	const allowed = new Set([...own, ...mailboxes.map((mailbox) => mailbox.id)]);
	return c.json({ items: await rowsFor(c.env, parsed.data.items.filter((item) => allowed.has(item.mailboxId))) });
});

/**
 * Allow or Block a new sender, once and for good, in every mailbox the person owns. Block moves their Inbox mail to
 * Junk; `decision: null` is Undo, and puts back exactly the messages Block moved.
 */
inboxRoutes.post("/api/v1/senders", async (c) => {
	const session = c.var.session;
	if (!session) return c.json({ error: "Unauthorized" }, 401);
	const parsed = z.object({
		address: z.string().trim().toLowerCase().email(),
		decision: z.enum(["allowed", "blocked"]).nullable(),
		restore: z.record(z.string(), z.array(z.string()).max(500)).default({}),
	}).safeParse(await c.req.json().catch(() => null));
	if (!parsed.success) return c.json({ error: "address and decision are required" }, 400);
	const { address, decision, restore } = parsed.data;
	const { own } = await inboxMailboxes(c.env, session);
	const moved = Object.fromEntries(await Promise.all(own.map(async (mailboxId) => [mailboxId,
		(await getMailboxStub(c.env, mailboxId).decideSender(address, decision, restore[mailboxId] ?? [], { kind: "user", id: session.sub })).moved,
	] as const)));
	return c.json({ moved });
});
