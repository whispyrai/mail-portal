import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import type { ConversationCommand, Place } from "../../shared/conversation-state.ts";
import { comparePositions, type ListName, type Membership } from "../../shared/lists.ts";
import { applySqliteMigrations, sqlStorage } from "../testing/sqlite-migrations.test.ts";
import { readRowsPage, type MergedRow, positionOf } from "../lib/list-merge.ts";
import { apply, settleQueued } from "./commands.ts";
import { readLists, unreadInbox, type ListRequest } from "./list-engine.ts";
import { mailboxMigrations } from "./migrations.ts";

/**
 * The lists' invariant nets. Over random sequences of arrivals, sends, commands, Undo, blocks, reclassification and time
 * passing: the stored list of every conversation equals the spec evaluated from scratch (an oracle that reads only the
 * mail and the state); the Inbox reads newest received first, whatever the mail is; every count equals the length of its
 * list read to the end; paging never repeats or skips a row while commands land between pages; the cross-mailbox merge
 * reads in one stable order, and a message that reached several mailboxes is one row carrying each copy, unread while
 * any copy is.
 */
const DAY = 24 * 60 * 60 * 1000;
const PERSON = { kind: "user" as const, id: "u-hesham" };
const SYSTEM = { kind: "system" as const };
const PLACE_LISTS: ListName[] = ["inbox", "done", "junk", "trash"];

function random(seed: number) {
	return () => {
		seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
		let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const SENDERS = [
	{ address: "sara@buyers.example", person: true },
	{ address: "omar@lead.example", person: true },
	{ address: "pitch@growth.example", person: true },
	{ address: "events@expo.example", person: true },
	{ address: "alerts@meta.example", person: false },
	{ address: "billing@stripe.example", person: false },
	{ address: "news@weekly.example", person: false },
];

type Clock = { now(): string; advance(ms: number): void };

function mailbox(me: string, clock: Clock) {
	const db = new DatabaseSync(":memory:");
	applySqliteMigrations(db, mailboxMigrations);
	const sql = sqlStorage(db);
	let serial = 0;
	const insert = db.prepare(`INSERT INTO emails (id, thread_id, folder_id, date, sender, sender_name, recipient, subject, body, read, category, classification, message_id)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
	const run = (command: Parameters<typeof apply>[1]["command"], conversationIds: string[], actor = PERSON, batch?: string) =>
		apply(sql, { actor, command, conversationIds, at: clock.now(), ...(batch ? { batch } : {}) });
	return {
		db, sql, me,
		/**
		 * A message from `sender`; `copy` makes it one message that also reached other mailboxes: the same Message-ID,
		 * stamped on arrival here `lag` ms after it reached the first.
		 */
		receive(conversation: string, sender: typeof SENDERS[number], flags: { critical?: boolean; notice?: "urgent" | "action" | null; outreach?: boolean },
			copy?: { messageId: string; to: string; lag: number }) {
			const id = `${me}-m${++serial}`;
			if (!copy) clock.advance(60_000);
			const at = copy ? new Date(Date.parse(clock.now()) + copy.lag).toISOString() : clock.now();
			const classification = {
				kind: sender.person ? "person" : "notification", authenticity: "authenticated", notice: flags.notice ?? null,
				critical: Boolean(flags.critical), outreach: Boolean(flags.outreach), badge: null, company: sender.person ? null : sender.address.split("@")[1]!.split(".")[0],
				role: null, label: null, needsModelLabel: false,
			};
			insert.run(id, conversation, "inbox", at, sender.address, sender.address.split("@")[0]!, copy?.to ?? me, `About ${conversation}`, "Hello?", 0,
				sender.person ? "people" : "updates", JSON.stringify(classification), copy?.messageId ?? `<${id}>`);
			db.prepare("UPDATE emails SET category = ? WHERE id = ?").run(sender.person ? "people" : "updates", id);
			run({ kind: "arrive", emailId: id, arrival: "received" }, [conversation], SYSTEM);
			return id;
		},
		send(conversation: string, to: string) {
			const id = `${me}-m${++serial}`;
			clock.advance(60_000);
			insert.run(id, conversation, "sent", clock.now(), me, "Me", to, `About ${conversation}`, "Can you confirm by Tuesday?", 1, "people", null, `<${id}>`);
			db.prepare("INSERT OR IGNORE INTO recipient_interactions (source_email_id, address, direction, occurred_at) VALUES (?, ?, 'sent', ?)").run(id, to, clock.now());
			run({ kind: "arrive", emailId: id, arrival: "sent" }, [conversation]);
			return id;
		},
		command: (command: ConversationCommand, ids: string[]) => run(command, ids),
		undo: (batch: string) => run({ kind: "undo", batch }, []),
		decide(address: string, decision: "allowed" | "blocked") {
			db.prepare("INSERT INTO sender_decisions (address, decision, decided_at) VALUES (?, ?, ?) ON CONFLICT(address) DO UPDATE SET decision = excluded.decision")
				.run(address, decision, clock.now());
			const theirs = (db.prepare("SELECT DISTINCT COALESCE(thread_id, id) AS id FROM emails WHERE folder_id = 'inbox' AND sender = ? COLLATE NOCASE").all(address) as { id: string }[]).map((row) => row.id);
			if (decision === "blocked") run({ kind: "place", place: "junk" }, theirs.filter((id) => (db.prepare("SELECT place FROM conversation_state WHERE conversation_id = ?").get(id) as { place: string } | undefined)?.place === "inbox"));
			run({ kind: "settle", reason: "sender" }, theirs, SYSTEM);
		},
		reclassify(emailId: string, patch: Record<string, unknown>) {
			const row = db.prepare("SELECT classification FROM emails WHERE id = ?").get(emailId) as { classification: string };
			db.prepare("UPDATE emails SET classification = ? WHERE id = ?").run(JSON.stringify({ ...JSON.parse(row.classification), ...patch }), emailId);
		},
		settle: () => void settleQueued(sql),
		read: (requests: ListRequest[]) => readLists(sql, requests),
		ids: () => (db.prepare("SELECT conversation_id FROM conversation_state ORDER BY conversation_id").all() as { conversation_id: string }[]).map((row) => row.conversation_id),
		emailIds: () => (db.prepare("SELECT id FROM emails WHERE folder_id = 'inbox'").all() as { id: string }[]).map((row) => row.id),
		stored: () => new Map((db.prepare("SELECT conversation_id, list, sort_at, email_id FROM conversation_lists").all() as { conversation_id: string; list: Membership; sort_at: string; email_id: string }[])
			.map((row) => [row.conversation_id, { list: row.list, sortAt: row.sort_at, shownId: row.email_id }])),
	};
}
type Mailbox = ReturnType<typeof mailbox>;

type Expected = { list: Membership; sortAt: string; shownId: string };

/** The spec evaluated from scratch, from the mail and the state alone: no stored list, no incremental step. */
function oracle(box: Mailbox): Map<string, Expected> {
	const mail = box.db.prepare("SELECT id, COALESCE(thread_id, id) AS conversation, folder_id AS folder, date FROM emails WHERE folder_id IN ('inbox', 'sent')").all() as
		{ id: string; conversation: string; folder: string; date: string }[];
	const states = box.db.prepare("SELECT conversation_id, place FROM conversation_state").all() as { conversation_id: string; place: Place }[];
	const newest = (rows: typeof mail) => [...rows].sort((a, b) => (a.date === b.date ? (a.id < b.id ? 1 : -1) : a.date < b.date ? 1 : -1))[0];
	return new Map(states.map((state) => {
		const own = mail.filter((each) => each.conversation === state.conversation_id);
		const received = newest(own.filter((each) => each.folder === "inbox"));
		const shown = state.place === "inbox" && received ? received : newest(own)!;
		return [state.conversation_id, { list: state.place !== "inbox" ? state.place : received ? "inbox" : "outgoing", sortAt: shown.date, shownId: shown.id }];
	}));
}

/** Every row of a list, page by page, through the same merge the API uses. */
async function readAll(boxes: Mailbox[], list: ListName, limit = 7, between?: () => void) {
	const byId = new Map(boxes.map((box) => [box.me, box]));
	const read = async (mailboxId: string, requests: ListRequest[]) => byId.get(mailboxId)!.read(requests);
	const mailboxes = boxes.map((box) => box.me);
	const rows: MergedRow[] = [];
	let total = 0;
	for (let cursor: string | null = null, first = true; first || cursor; first = false) {
		const page = await readRowsPage(read, mailboxes, list, { cursor, limit });
		assert.ok(page, "a cursor the engine gave back is always read");
		rows.push(...page.items);
		total = page.total;
		cursor = page.nextCursor;
		between?.();
	}
	return { rows, total };
}

function randomStep(box: Mailbox, next: () => number, clock: Clock, batches: string[]) {
	const pick = next();
	const ids = box.ids();
	const any = () => ids[Math.floor(next() * ids.length)]!;
	const conversation = () => (ids.length && next() < 0.6 ? any() : `c${Math.floor(next() * 40)}`);
	const who = SENDERS[Math.floor(next() * SENDERS.length)]!;
	if (pick < 0.3) {
		box.receive(conversation(), who, {
			critical: !who.person && next() < 0.2, notice: !who.person && next() < 0.4 ? (next() < 0.5 ? "urgent" : "action") : null, outreach: who.person && next() < 0.5,
		});
	} else if (pick < 0.42) box.send(conversation(), who.address);
	else if (pick < 0.62 && ids.length) {
		const command: ConversationCommand = { kind: "place", place: (["inbox", "done", "junk", "trash"] as const)[Math.floor(next() * 4)]! };
		batches.push(box.command(command, [any(), any()]).batch);
	} else if (pick < 0.7 && batches.length) box.undo(batches[Math.floor(next() * batches.length)]!);
	else if (pick < 0.75) box.decide(who.address, next() < 0.5 ? "allowed" : "blocked");
	else if (pick < 0.85) {
		const mail = box.emailIds();
		if (mail.length) box.reclassify(mail[Math.floor(next() * mail.length)]!, { critical: next() < 0.3, notice: next() < 0.5 ? "action" : null, outreach: next() < 0.5 });
	} else clock.advance(Math.floor(next() * 20 * DAY));
	box.settle();
}

function clockAt(start: string): Clock {
	let at = Date.parse(start);
	mock.timers.reset();
	mock.timers.enable({ apis: ["Date"], now: at });
	return {
		now: () => new Date(at).toISOString(),
		advance(ms: number) { at += ms; mock.timers.setTime(at); },
	};
}

test("list membership equals the spec for random state sequences", () => {
	for (const seed of [1, 2, 3, 4, 5, 6]) {
		const clock = clockAt("2026-10-01T09:00:00Z");
		const box = mailbox("contact@mailbox.example", clock);
		const next = random(seed);
		const batches: string[] = [];
		for (let step = 0; step < 160; step++) {
			randomStep(box, next, clock, batches);
			if (step % 8 === 0) assert.deepEqual(box.stored(), oracle(box), `seed ${seed}, step ${step}`);
		}
		assert.deepEqual(box.stored(), oracle(box), `seed ${seed}, end`);
		mock.timers.reset();
	}
});

test("counts equal list lengths and every conversation is in exactly one place list", async () => {
	for (const seed of [11, 12, 13]) {
		const clock = clockAt("2026-10-01T09:00:00Z");
		const box = mailbox("contact@mailbox.example", clock);
		const next = random(seed);
		const batches: string[] = [];
		for (let step = 0; step < 120; step++) randomStep(box, next, clock, batches);
		const seen = new Map<string, string[]>();
		for (const list of PLACE_LISTS) {
			const { rows, total } = await readAll([box], list);
			assert.equal(total, rows.length, `${list}: count ${total}, rows ${rows.length} (seed ${seed})`);
			for (const row of rows) seen.set(row.conversation_id, [...seen.get(row.conversation_id) ?? [], list]);
		}
		const sent = new Set((await readAll([box], "sent")).rows.map((row) => row.conversation_id));
		for (const [id, { list }] of box.stored()) {
			if (list === "outgoing") {
				assert.equal(seen.get(id), undefined, `${id} is only our mail and reads in no place list`);
				assert.ok(sent.has(id), `${id} is only our mail and reads in Sent`);
			} else assert.deepEqual(seen.get(id), [list], `${id} reads in exactly one place list`);
		}
		assert.equal(box.stored().size, box.ids().length, "every conversation with a state is listed");
		mock.timers.reset();
	}
});

test("paging never repeats or skips a row while commands land between pages", async () => {
	for (const seed of [21, 22, 23, 24]) {
		const clock = clockAt("2026-10-01T09:00:00Z");
		const box = mailbox("contact@mailbox.example", clock);
		const next = random(seed);
		const batches: string[] = [];
		for (let step = 0; step < 150; step++) randomStep(box, next, clock, batches);
		for (const list of ["inbox", "done"] as const) {
			const before = new Set([...box.stored()].filter(([, row]) => row.list === list).map(([id]) => id));
			const touched = new Set<string>();
			const { rows } = await readAll([box], list, 3, () => {
				const ids = box.ids();
				const id = ids[Math.floor(next() * ids.length)]!;
				touched.add(id);
				box.command({ kind: "place", place: next() < 0.5 ? "done" : "inbox" }, [id]);
				box.settle();
			});
			const read = rows.map((row) => row.conversation_id);
			assert.equal(new Set(read).size, read.length, `${list}: no row twice (seed ${seed})`);
			const after = new Set([...box.stored()].filter(([, row]) => row.list === list).map(([id]) => id));
			for (const id of before) if (after.has(id) && !touched.has(id)) assert.ok(read.includes(id), `${list}: ${id} stayed and was read (seed ${seed})`);
		}
		mock.timers.reset();
	}
});

test("the cross-mailbox merge reads in one stable order", async () => {
	const clock = clockAt("2026-10-01T09:00:00Z");
	const boxes = ["a@mailbox.example", "b@mailbox.example", "c@mailbox.example"].map((me) => mailbox(me, clock));
	const next = random(31);
	const batches: string[] = [];
	for (let step = 0; step < 240; step++) randomStep(boxes[step % 3]!, next, clock, batches.filter(() => false));
	// Ties across mailboxes: the same moment in every mailbox.
	for (const box of boxes) box.receive("tie", SENDERS[0]!, {});
	for (const list of ["inbox", "done", "junk", "sent"] as ListName[]) {
		const first = await readAll(boxes, list, 4);
		const again = await readAll(boxes, list, 9);
		assert.deepEqual(first.rows.map(positionOf), again.rows.map(positionOf), `${list}: the same order at any page size`);
		const sorted = [...first.rows].sort((a, b) => comparePositions(positionOf(a), positionOf(b)));
		assert.deepEqual(first.rows.map(positionOf), sorted.map(positionOf), `${list}: the merge follows the list's order`);
		assert.equal(first.total, first.rows.length, `${list}: the merged count is the merged length`);
	}
	mock.timers.reset();
});

test("older mail is reached past pages of another mailbox's copies, at any page size", async () => {
	const clock = clockAt("2026-12-01T09:00:00Z");
	const boxes = ["a@mailbox.example", "b@mailbox.example"].map((me) => mailbox(me, clock));
	const [first, second] = boxes as [Mailbox, Mailbox];
	for (let index = 0; index < 130; index++) second.receive(`own-${index}`, SENDERS[0]!, {});
	// Both mailboxes hold these; the second lists its copies a day later, ahead of every row that shows.
	for (let index = 0; index < 60; index++) {
		clock.advance(60_000);
		const copy = { messageId: `<both-${index}@sender.example>`, to: "list@team.example" };
		first.receive(`both-${index}`, SENDERS[0]!, {}, { ...copy, lag: 0 });
		second.receive(`both-${index}`, SENDERS[0]!, {}, { ...copy, lag: DAY });
	}
	for (const limit of [7, 25, 100]) {
		const { rows, total } = await readAll(boxes, "inbox", limit);
		assert.deepEqual([rows.length, new Set(rows.map((row) => row.conversation_id)).size, total], [190, 190, 190], `${limit} a page`);
		assert.equal((await readAll([second], "inbox", limit)).rows.length, 190, `one mailbox, ${limit} a page`);
	}
	const read = async (mailboxId: string, requests: ListRequest[]) => boxes.find((box) => box.me === mailboxId)!.read(requests);
	assert.equal((await readRowsPage(read, boxes.map((box) => box.me), "inbox", { limit: 7 }))!.items.length > 0, true, "a page before more mail is never empty");
	mock.timers.reset();
});

test("a code that arrives after older mail is the top row, and our reply does not move a row", async () => {
	const clock = clockAt("2026-12-01T09:00:00Z");
	const box = mailbox("contact@mailbox.example", clock);
	const inbox = async () => (await readAll([box], "inbox")).rows.map((row) => row.conversation_id);
	box.receive("buyer", SENDERS[0]!, {});
	box.receive("bill", SENDERS[5]!, { critical: true, notice: "urgent" });
	box.receive("code", SENDERS[4]!, {});
	assert.deepEqual(await inbox(), ["code", "bill", "buyer"]);
	box.send("buyer", SENDERS[0]!.address);
	assert.deepEqual(await inbox(), ["code", "bill", "buyer"]);
	mock.timers.reset();
});

test("a message that reached several mailboxes (To, Cc or Bcc) is one row carrying each copy, unread while any copy is, and the unread counts are those rows", async () => {
	for (const seed of [41, 42, 43, 44]) {
		const clock = clockAt("2026-10-01T09:00:00Z");
		const boxes = ["a@mailbox.example", "b@mailbox.example", "c@mailbox.example"].map((me) => mailbox(me, clock));
		const next = random(seed);
		const batches = new Map(boxes.map((box) => [box, [] as string[]]));
		let copies = 0;
		let differ = 0;
		for (let step = 0; step < 300; step++) {
			if (next() < 0.2) {
				// One message to several of the mailboxes: the same Message-ID, addressed to each, landing a few ms apart.
				const reached = boxes.filter(() => next() < 0.7);
				if (reached.length < 2) continue;
				const who = SENDERS[Math.floor(next() * SENDERS.length)]!;
				const conversation = `s${Math.floor(next() * 12)}`;
				clock.advance(60_000);
				// However it reached them: each mailbox named on To or Cc, or none of them (Bcc).
				const how = next();
				const to = how < 0.35 ? reached.map((box) => box.me).join(", ") : how < 0.6 ? reached[0]!.me : "list@team.example";
				const copy = { messageId: `<copy-${++copies}@sender.example>`, to };
				reached.forEach((box, index) => box.receive(conversation, who, {}, { ...copy, lag: index * Math.floor(1 + next() * 300) }));
			} else {
				const box = boxes[step % 3]!;
				randomStep(box, next, clock, batches.get(box)!);
				if (next() < 0.5 && box.ids().length) box.command({ kind: "read", read: next() < 0.7 }, [box.ids()[Math.floor(next() * box.ids().length)]!]);
			}
		}
		for (const box of boxes) box.settle();
		const expected = new Map(boxes.flatMap((box) => {
			const read = new Map((box.db.prepare("SELECT conversation_id AS id, read FROM conversation_state").all() as { id: string; read: number }[]).map((row) => [row.id, row.read === 1]));
			return [...oracle(box)].map(([id, each]) => {
				const { message_id: message } = box.db.prepare("SELECT message_id FROM emails WHERE id = ?").get(each.shownId) as { message_id: string };
				return [`${box.me}/${id}`, { ...each, message, read: read.get(id)! }] as const;
			});
		}));
		for (const list of PLACE_LISTS) {
			const { rows, total } = await readAll(boxes, list, 4);
			const addresses = (row: MergedRow) => (row.copies ?? [{ mailboxId: row.mailboxId, conversationId: row.conversation_id }]).map((copy) => `${copy.mailboxId}/${copy.conversationId}`);
			const want = [...expected].filter(([, each]) => each.list === list);
			assert.deepEqual(rows.flatMap(addresses).toSorted(), want.map(([address]) => address).toSorted(), `${list}: every conversation the spec lists, each once (seed ${seed})`);
			assert.equal(rows.length, new Set(want.map(([, each]) => each.message)).size, `${list}: one row per message (seed ${seed})`);
			assert.equal(total, rows.length, `${list}: the count is the rows (seed ${seed})`);
			for (const row of rows) {
				const reads = addresses(row).map((address) => expected.get(address)!.read);
				assert.equal(row.thread_unread_count > 0, reads.includes(false), `${list}: ${row.conversation_id} is unread while any copy is (seed ${seed})`);
				if (row.copies) assert.deepEqual(row.copies.map((copy) => copy.read), reads);
				if (new Set(reads).size > 1) differ++;
			}
		}
		const unread = boxes.map((box) => Object.values(unreadInbox(box.sql).conversations));
		for (const [index, box] of boxes.entries()) {
			assert.equal(unread[index]!.length, (await readAll([box], "inbox")).rows.filter((row) => row.thread_unread_count > 0).length, `one mailbox's count is its unread rows (seed ${seed})`);
		}
		assert.equal(new Set(unread.flat()).size, (await readAll(boxes, "inbox")).rows.filter((row) => row.thread_unread_count > 0).length,
			`all mailboxes' count is the merged list's unread rows (seed ${seed})`);
		assert.ok(copies > 0 && differ > 0, "some copies differed in read state");
		mock.timers.reset();
	}
});
