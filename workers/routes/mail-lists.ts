import { type Context, Hono } from "hono";
import { isMailCategory, type ConversationListRow, type CrossMailboxRow, type MailCategory, type WaitingDraft } from "../../shared/conversation.ts";
import { signedByTeammate } from "../lib/imported-mail-handler.ts";
import type { SessionClaims } from "../lib/auth.ts";
import { draftBodyHtml, getMailboxStub } from "../lib/email-helpers.ts";
import { companyFromDomain, FOLLOW_UP_MIN_AGE_MS, prepareFollowUpText } from "../lib/ai/follow-up.ts";
import { parseRecipientText } from "../../shared/recipient-addresses.ts";
import { writingBody } from "../lib/ai/thread.ts";
import { listStableLiveMailboxes } from "../lib/live-mailbox-authorization.ts";
import type { MailboxDO } from "../durableObject/index.ts";
import type { Env } from "../types.ts";

type ListContext = {
	Bindings: Env;
	Variables: { session?: SessionClaims; mailboxStub?: DurableObjectStub<MailboxDO> };
};

/** All Inboxes reads at most this many mailboxes; past it the list is the newest of the first ones by address. */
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

type HandlerEvidence = Pick<ConversationListRow, "last_handled_by" | "last_handled_at"> & {
	mailboxId?: string;
	imported_sent_at?: string | null;
	imported_signature_candidate?: string | null;
};

async function mailboxDisplayName(env: Env, address: string) {
	const document = await env.BUCKET.get(`mailboxes/${address}.json`);
	const settings = await document?.json<{ fromName?: string }>();
	return settings?.fromName?.trim();
}

async function teammateName(env: Env, user: { email: string; mailbox_address: string }) {
	return await mailboxDisplayName(env, user.mailbox_address) || user.email.split("@")[0];
}

export async function withHandlerNames<T extends HandlerEvidence>(env: Env, rows: T[], mailboxId?: string) {
	const users = new Map<string, { id: string; email: string; mailbox_address: string }>();
	const ids = [...new Set(rows.flatMap((row) => row.last_handled_by ? [row.last_handled_by] : []))];
	if (ids.length) {
		const { results } = await env.DB.prepare(
			`SELECT id, email, mailbox_address FROM users WHERE id IN (${ids.map(() => "?").join(", ")})`,
		).bind(...ids).all<{ id: string; email: string; mailbox_address: string }>();
		for (const user of results) users.set(user.id, user);
	}
	const candidateBoxes = [...new Set(rows.flatMap((row) => {
		const box = row.mailboxId ?? mailboxId;
		return row.imported_signature_candidate && box ? [box] : [];
	}))];
	const roster = new Map<string, string[]>();
	if (candidateBoxes.length) {
		const { results } = await env.DB.prepare(
			`SELECT m.id AS mailbox, u.id, u.email, u.mailbox_address FROM mailboxes m
			JOIN users u ON u.role = 'ADMIN' OR EXISTS (
				SELECT 1 FROM mailbox_memberships mm WHERE mm.mailbox_id = m.id AND mm.user_id = u.id
			)
			WHERE m.type = 'SHARED' AND m.id IN (${candidateBoxes.map(() => "?").join(", ")})`,
		).bind(...candidateBoxes).all<{ mailbox: string; id: string; email: string; mailbox_address: string }>();
		for (const user of results) {
			users.set(user.id, user);
			const members = roster.get(user.mailbox) ?? [];
			members.push(user.id);
			roster.set(user.mailbox, members);
		}
	}
	const [names, teamNames] = await Promise.all([
		Promise.all([...users.values()].map(async (user) => [user.id, await teammateName(env, user)] as const)).then((names) => new Map(names)),
		Promise.all([...roster.keys()].map(async (box) => [box, await mailboxDisplayName(env, box)] as const)).then((names) => new Map(names)),
	]);
	return rows.map(({ imported_signature_candidate, imported_sent_at, ...row }) => {
		const box = row.mailboxId ?? mailboxId ?? "";
		const memberNames = (roster.get(box) ?? []).flatMap((id) => names.get(id) ?? []);
		const aliases = [teamNames.get(box), box.split("@")[1]?.split(".")[0]].filter((name): name is string => Boolean(name));
		const credited = !row.last_handled_by && imported_signature_candidate ? signedByTeammate(imported_signature_candidate, memberNames, aliases) : null;
		return {
			...row,
			last_handled_at: row.last_handled_at ?? (credited ? imported_sent_at : null),
			last_handled_name: row.last_handled_by ? names.get(row.last_handled_by) ?? null : credited,
		};
	});
}

/** The person's own mail: their mailbox and the shared ones they belong to, never the ones only an admin can open. */
async function myMailboxes(env: Env, session: SessionClaims) {
	return (await listStableLiveMailboxes(env, session.sub, session.sessionVersion)).filter((mailbox) => mailbox.mine).slice(0, MAX_MAILBOXES).map((mailbox) => mailbox.id);
}

/** Newest first across mailboxes; equal times order by mailbox, then conversation. */
const newestFirst = (a: CrossMailboxRow, b: CrossMailboxRow) =>
	b.latest_at.localeCompare(a.latest_at) || a.mailboxId.localeCompare(b.mailboxId) || a.conversation_id.localeCompare(b.conversation_id);

/** One message sent to several of the person's mailboxes (an invite to the team) shows once, where it sorts first. */
export function onceEach(rows: CrossMailboxRow[]) {
	const seen = new Set<string>();
	return rows.filter((row) => {
		if (!row.sender || !row.date) return true;
		const key = `${row.sender.toLowerCase()}\n${row.subject ?? ""}\n${row.date}`;
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
}

export const mailListRoutes = new Hono<ListContext>();

/** All Inboxes: one paged list over the person's own mail, newest first, with the tabs' counts; `needsReply=1` keeps the mail waiting on an answer. */
mailListRoutes.get("/api/v1/inbox", async (c) => {
	const session = c.var.session;
	if (!session) return c.json({ error: "Unauthorized" }, 401);
	const rawCategory = c.req.query("category");
	if (rawCategory !== undefined && !isMailCategory(rawCategory)) return c.json({ error: "Unknown category" }, 400);
	const category: MailCategory | null = rawCategory ?? null;
	const needsReply = c.req.query("needsReply") === "1";
	const limit = pageLimit(c.req.query("limit"));
	const cursor = decodeCursor(c.req.query("cursor"));
	if (c.req.query("cursor") && !cursor) return c.json({ error: "Invalid cursor" }, 400);
	const mailboxes = await myMailboxes(c.env, session);
	const pages = await Promise.all(
		mailboxes.map(async (mailboxId) => {
			const stub = getMailboxStub(c.env, mailboxId);
			const [rows, counts] = await Promise.all([
				stub.getInboxPage({
					category,
					needsReply,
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
	const merged = onceEach(pages.flatMap((page) => page.rows).sort(newestFirst));
	const page = merged.slice(0, limit);
	// Machine mail the model marked Needs Reply is shown without the mark, so it stays out of the Needs Reply list.
	const items = await withHandlerNames(c.env, needsReply ? page.filter((row) => row.ai_label === "needs_reply") : page);
	const last = page.at(-1);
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

/** The follow-ups written ahead for the first rows of a Waiting on them list, so the draft opens whole. */
const PREPARED_FOLLOW_UP_ROWS = 10;

async function prepareWaitingDrafts(env: Env, items: CrossMailboxRow[], shared: Set<string>): Promise<WaitingDraft[]> {
	const drafts = await Promise.allSettled(items.slice(0, PREPARED_FOLLOW_UP_ROWS).map(async (row) => {
		const stub = getMailboxStub(env, row.mailboxId);
		const sent = await stub.getEmail(row.id);
		if (!sent || sent.folder_id !== "sent") return null;
		// A row named after the company has nobody to greet by name; its follow-up greets the company's team.
		const domain = parseRecipientText(sent.recipient ?? "")[0]?.split("@")[1] ?? "";
		const person = row.follow_up_name && row.follow_up_name !== companyFromDomain(domain) ? row.follow_up_name.split(/\s+/)[0] : undefined;
		const text = prepareFollowUpText({
			subject: sent.subject ?? "", body: await writingBody(env, stub, sent, 2000), recipient: sent.recipient ?? "",
		}, person, shared.has(row.mailboxId), undefined,
			Date.now() - Date.parse(row.latest_at) < FOLLOW_UP_MIN_AGE_MS);
		return { mailboxId: row.mailboxId, id: row.id, text, body: draftBodyHtml(text) };
	}));
	return drafts.flatMap((draft) => draft.status === "fulfilled" && draft.value ? [draft.value] : []);
}

/** Waiting on them over some mailboxes: the conversations they owe us a reply in, newest first, one page at a time. */
async function waitingPage(env: Env, mailboxes: { id: string }[], query: (name: string) => string | undefined) {
	const limit = pageLimit(query("limit"));
	const cursor = decodeCursor(query("cursor"));
	if (query("cursor") && !cursor) return null;
	const now = Date.now();
	const lists = await Promise.all(mailboxes.map(async ({ id: mailboxId }) => {
		const rows = await getMailboxStub(env, mailboxId).listWaiting({
			at: cursor?.at ?? null,
			ties: !cursor || mailboxId >= cursor.m,
			after: cursor && mailboxId === cursor.m ? cursor.c : "",
			limit: limit + 1,
		}, now);
		return rows.map((row) => ({ ...(row as CrossMailboxRow), mailboxId }));
	}));
	const merged = lists.flat().sort(newestFirst);
	const items = await withHandlerNames(env, merged.slice(0, limit));
	const last = items.at(-1);
	return { items, nextCursor: merged.length > limit && last ? encodeCursor({ at: last.latest_at, m: last.mailboxId, c: last.conversation_id }) : null };
}

/** The mailboxes a Waiting on them list covers: All Inboxes' are the person's own, a mailbox's is that one. */
async function waitingMailboxes(c: Context<ListContext>) {
	const session = c.var.session!;
	const mailboxes = await listStableLiveMailboxes(c.env, session.sub, session.sessionVersion);
	const mailboxId = c.req.param("mailboxId");
	return mailboxId ? mailboxes.filter((entry) => entry.id === mailboxId) : mailboxes.filter((mailbox) => mailbox.mine).slice(0, MAX_MAILBOXES);
}

for (const base of ["/api/v1/waiting", "/api/v1/mailboxes/:mailboxId/waiting"]) {
	/** The list answers at once; the follow-ups for its first rows come from `/drafts` after it. */
	mailListRoutes.get(base, async (c) => {
		if (!c.var.session) return c.json({ error: "Unauthorized" }, 401);
		const mailboxes = await waitingMailboxes(c);
		if (!mailboxes.length && c.req.param("mailboxId")) return c.json({ error: "Mailbox not found" }, 404);
		const page = await waitingPage(c.env, mailboxes, (name) => c.req.query(name));
		return page ? c.json(page) : c.json({ error: "Invalid cursor" }, 400);
	});
	mailListRoutes.get(`${base}/drafts`, async (c) => {
		if (!c.var.session) return c.json({ error: "Unauthorized" }, 401);
		const mailboxes = await waitingMailboxes(c);
		if (!mailboxes.length && c.req.param("mailboxId")) return c.json({ error: "Mailbox not found" }, 404);
		const page = await waitingPage(c.env, mailboxes, () => undefined);
		const shared = new Set(mailboxes.filter((mailbox) => mailbox.type === "SHARED").map((mailbox) => mailbox.id));
		return c.json({ drafts: await prepareWaitingDrafts(c.env, page!.items, shared) });
	});
}

mailListRoutes.post("/api/v1/mailboxes/:mailboxId/waiting/dismiss", async (c) => {
	const body = (await c.req.json().catch(() => null)) as { conversationId?: unknown } | null;
	if (typeof body?.conversationId !== "string" || !body.conversationId) return c.json({ error: "conversationId is required" }, 400);
	return (await c.var.mailboxStub!.dismissFollowUp(body.conversationId))
		? c.json({ dismissed: true })
		: c.json({ error: "Conversation not found" }, 404);
});

/** Why a sent message failed and what to do, for Fix and resend; 404 when it did not fail. */
mailListRoutes.get("/api/v1/mailboxes/:mailboxId/emails/:emailId/delivery-failure", async (c) => {
	const failure = await c.var.mailboxStub!.getDeliveryFailure(c.req.param("emailId"));
	return c.json({ failure: failure ?? null });
});
