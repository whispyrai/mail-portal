import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test, { beforeEach } from "node:test";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Run } from "./conversations.ts";

type Toast = { title: string; description?: string; actions?: Array<{ onClick(): void }> };
const toasts: Toast[] = [];
const kumo = `export const useKumoToastManager = () => ({ add: (toast) => (globalThis.shown.push(toast), String(globalThis.shown.length)), close() {} });`;
Object.assign(globalThis, { shown: toasts, requestAnimationFrame: (run: () => void) => run() });
registerHooks({ resolve: (name, context, next) => name === "@cloudflare/kumo" ? { url: `data:text/javascript,${encodeURIComponent(kumo)}`, shortCircuit: true } : next(name, context) });
const { allUnread, keepUnread, learnEvents, learnUnread, unreadNow, useBlockSender, useRun, withState } = await import("./conversations.ts");
const { applyFeedResult } = await import("./mail-feed.ts");

const ME = "me@example.com";
const SALES = "sales@example.com";
type Sent = { mailboxId: string; command: { kind: string; through?: number; batch?: string }; conversationIds: string[]; batch?: string };

/** Every mailbox's log, in one count: whatever is said later is newer. */
let clock = 0;

/** The action a screen gets, the commands that reach the mailboxes, and the mailboxes that refuse them. */
function screen(refuses: readonly string[] = []) {
	const sent: Sent[] = [];
	const states = new Map<string, boolean>();
	globalThis.fetch = async (url, init) => {
		const body = { mailboxId: decodeURIComponent(String(url).split("/")[4]), ...JSON.parse(String(init?.body)) } as Sent;
		sent.push(body);
		if (refuses.includes(body.mailboxId)) return Response.json({ error: "The mailbox is busy." }, { status: 503 });
		const undo = body.command.kind === "undo";
		if (!undo) for (const id of body.conversationIds) states.set(`${body.mailboxId} ${id}`, true);
		const ids = undo ? [...states.keys()].filter((key) => key.startsWith(`${body.mailboxId} `)).map((key) => key.split(" ")[1]) : body.conversationIds;
		return Response.json({ batch: "b", conversations: ids.map((conversationId) => ({ conversationId, seq: ++clock, state: { place: "inbox", owed: "nobody", read: !undo } })) });
	};
	let run!: (run: Run) => string;
	let block!: ReturnType<typeof useBlockSender>;
	const Screen = () => { run = useRun(); block = useBlockSender(); return null; };
	renderToString(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(Screen)));
	return { run, block, sent };
}

const hear = (mailboxId: string, conversations: Record<string, string>) => learnUnread(mailboxId, { seq: ++clock, through: clock, conversations });
const settled = () => new Promise((done) => setTimeout(done, 20));
const count = (mailboxId: string) => unreadNow().mailboxes.get(mailboxId)?.size;
const inbox = (id: string, extra = {}) => ({ id, conversation_id: id, place: "inbox" as const, owed: "nobody" as const, read: false, thread_unread_count: 1, state_seq: 1, ...extra });
const markAllRead: Pick<Run, "command" | "done"> = { command: { kind: "read", read: true }, done: "Marked read" };

beforeEach(() => {
	keepUnread(new Set());
	toasts.length = 0;
});

test("each mailbox counts its own unread mail and all of them count a message two hold once", () => {
	hear(ME, { code: "m-code", both: "m-both" });
	hear(SALES, { theirs: "m-both", lead: "m-lead" });
	assert.deepEqual([count(ME), count(SALES), unreadNow().all], [2, 2, 3]);
	keepUnread(new Set([ME]));
	assert.deepEqual([count(ME), count(SALES), unreadNow().all], [2, undefined, 2], "a mailbox taken away counts for nothing");
});

test("counts move at once with what the person does, and with what a teammate did", async () => {
	hear(ME, { a: "m-a", b: "m-b" });
	hear(SALES, { c: "m-c" });
	const { run } = screen();
	run({ command: { kind: "read", read: true }, rows: [{ mailboxId: ME, row: inbox("a") }] });
	assert.equal(count(ME), 1, "before the mailbox has answered");
	run({ command: { kind: "place", place: "done" }, rows: [{ mailboxId: ME, row: inbox("b") }] });
	assert.equal(unreadNow().all, 1);
	learnEvents(SALES, [{ seq: ++clock, conversationId: "c", after: { place: "inbox", owed: "nobody", read: true } }] as never);
	assert.equal(unreadNow().all, 0);
	await settled();
	assert.equal(unreadNow().all, 0);
});

test("a row is unread while any copy of its message is, each copy by its own state", () => {
	const row = inbox("x1", { read: false, thread_unread_count: 1, copies: [{ mailboxId: ME, conversationId: "x1", read: true, stateSeq: 1 }, { mailboxId: SALES, conversationId: "x2", read: false, stateSeq: 1 }] });
	assert.equal(withState(ME, row).thread_unread_count, 1);
	learnEvents(SALES, [{ seq: ++clock, conversationId: "x2", after: { place: "inbox", owed: "nobody", read: true } }] as never);
	assert.equal(withState(ME, row).thread_unread_count, 0);
});

test("Mark All Read reaches every unread conversation, loaded or not, and one Undo brings them all back", async () => {
	hear(ME, Object.fromEntries(Array.from({ length: 230 }, (_, index) => [`p${index}`, `m-p${index}`])));
	hear(SALES, { s1: "m-s1" });
	const heard = clock;
	const { run, sent } = screen();
	run({ ...markAllRead, ...allUnread([ME, SALES]) });
	assert.equal(unreadNow().all, 0);
	await settled();
	assert.equal(new Set(sent.flatMap((each) => each.conversationIds)).size, 231);
	assert.equal(new Set(sent.map((each) => each.batch)).size, 1);
	assert.deepEqual([...new Set(sent.map((each) => `${each.mailboxId} ${each.command.through}`))], [`${ME} ${heard - 1}`, `${SALES} ${heard}`], "nothing that arrives after the click");
	assert.equal(toasts.length, 1);
	toasts[0].actions![0].onClick();
	assert.equal(unreadNow().all, 231);
	await settled();
	assert.deepEqual(sent.filter((each) => each.command.kind === "undo").map((each) => each.mailboxId), [ME, SALES]);
	assert.equal(unreadNow().all, 231);
});

test("a mailbox that fails is named and its mail is unread again; the others stay read", async () => {
	hear(ME, { f1: "m-f1" });
	hear(SALES, { f2: "m-f2" });
	const { run } = screen([SALES]);
	run({ ...markAllRead, ...allUnread([ME, SALES]) });
	await settled();
	assert.deepEqual([count(ME), count(SALES)], [0, 1]);
	assert.ok(toasts.some((toast) => toast.description === `${SALES}: The mailbox is busy.`), JSON.stringify(toasts));
});

test("blocking the sender of an open conversation puts it in Junk at once, and Undo brings it back at once", async () => {
	const open = inbox("offer");
	const place = () => withState(ME, open).place;
	const { block } = screen();
	const asked: Array<(place: string) => void> = [];
	globalThis.fetch = (_url, init) => new Promise((done) => asked.push((where) => done(Response.json({
		batch: JSON.parse(String(init?.body)).batch, mailboxes: { [ME]: [{ conversationId: "offer", seq: ++clock + 1, state: { place: where, owed: "nobody", read: false } }] },
	}))));
	const blocked = block({ address: "a@offers.example", name: "A", mailboxId: ME, row: open });
	assert.equal(place(), "junk", "before the mailbox has answered");
	asked[0]("junk");
	await blocked;
	assert.equal(place(), "junk", "and once it has");
	toasts[0].actions![0].onClick();
	assert.equal(place(), "inbox", "Undo, before the mailbox has answered");
	asked[1]("inbox");
	await settled();
	assert.equal(place(), "inbox");
});

test("a block that fails leaves the conversation where it was", async () => {
	const { block } = screen();
	globalThis.fetch = async () => Response.json({ error: "The mailbox is busy." }, { status: 503 });
	await block({ address: "b@offers.example", name: "B", mailboxId: ME, row: inbox("kept") });
	assert.equal(withState(ME, inbox("kept")).place, "inbox");
	assert.equal(toasts[0].title, "Couldn’t block B");
});

test("a mailbox the feed names that the page does not know refreshes the mailbox list", () => {
	const cache = new QueryClient();
	const slice = { changes: [], nextCursor: "c", presence: [] };
	const stale = () => cache.getQueryState(["mailboxes"])!.isInvalidated;
	cache.setQueryData(["mailboxes"], [{ id: ME }]);
	applyFeedResult(cache, { mailboxes: { [ME]: slice }, cursors: {} }, null);
	assert.equal(stale(), false);
	applyFeedResult(cache, { mailboxes: { [ME]: slice, [SALES]: slice }, cursors: {} }, null);
	assert.equal(stale(), true);
});
