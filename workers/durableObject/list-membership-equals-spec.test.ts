import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import type { ConversationCommand, Owed, Place } from "../../shared/conversation-state.ts";
import {
	comparePositions, FIRST_CONTACT_SPAN_MS, INBOX_SECTIONS, type ListFacts, type ListName, listOf, type Membership,
} from "../../shared/lists.ts";
import { applySqliteMigrations, sqlStorage } from "../testing/sqlite-migrations.test.ts";
import { readGroupsPage, readRowsPage, type MergedRow, positionOf, withJudgedSenders } from "../lib/list-merge.ts";
import { apply, settleQueued } from "./commands.ts";
import { readLists, type ListRequest } from "./list-engine.ts";
import { queueExpired } from "./membership.ts";
import { mailboxMigrations } from "./migrations.ts";

/**
 * C1's invariant nets. Over random sequences of arrivals, sends, commands, Undo, Allow/Block, reclassification and time
 * passing: the stored list of every conversation equals the spec evaluated from scratch (an oracle that reads only the
 * mail and the state); every count equals the length of its list read to the end; every conversation is in exactly one
 * place list; paging never repeats or skips a row while commands land between pages; the cross-mailbox merge reads in
 * one stable order; across the person's mailboxes a sender is new only where none of them knows the sender, and a message
 * that reached several of them is one row carrying each copy.
 */
const DAY = 24 * 60 * 60 * 1000;
const PERSON = { kind: "user" as const, id: "u-hesham" };
const SYSTEM = { kind: "system" as const };
const PLACE_LISTS: ListName[] = ["needs-you", "waiting", "new-senders", "everything-else", "later", "done", "junk", "trash"];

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
		/** What the mailbox does before any read: due Later times, expired notices, then whatever is queued. */
		settle() {
			const due = (db.prepare("SELECT conversation_id FROM conversation_state WHERE place = 'later' AND later_until <= ?").all(clock.now()) as { conversation_id: string }[]).map((row) => row.conversation_id);
			if (due.length) run({ kind: "due" }, due, SYSTEM);
			queueExpired(sql, clock.now());
			settleQueued(sql);
		},
		read: (requests: ListRequest[]) => readLists(sql, requests),
		ids: () => (db.prepare("SELECT conversation_id FROM conversation_state ORDER BY conversation_id").all() as { conversation_id: string }[]).map((row) => row.conversation_id),
		emailIds: () => (db.prepare("SELECT id FROM emails WHERE folder_id = 'inbox'").all() as { id: string }[]).map((row) => row.id),
		stored: () => new Map((db.prepare("SELECT conversation_id, list, rank, sort_at FROM conversation_lists").all() as { conversation_id: string; list: Membership; rank: number; sort_at: string }[])
			.map((row) => [row.conversation_id, { list: row.list, rank: row.rank, sortAt: row.sort_at }])),
	};
}
type Mailbox = ReturnType<typeof mailbox>;

type Expected = { list: Membership; rank: number; sortAt: string; shownId: string | null };

/** One mailbox's mail, states and decisions, and each conversation's facts, read from scratch. */
function factsOf(box: Mailbox) {
	const all = <T>(query: string, ...args: (string | number | null)[]) => box.db.prepare(query).all(...args) as T[];
	type Mail = { id: string; conversation: string; folder: string; date: string; sender: string; category: string; classification: string | null };
	const mail = all<Mail>("SELECT id, COALESCE(thread_id, id) AS conversation, folder_id AS folder, date, lower(trim(sender)) AS sender, category, classification FROM emails");
	const states = all<{ conversation_id: string; place: Place; owed: Owed; later_until: string | null }>("SELECT * FROM conversation_state");
	const placeOf = new Map(states.map((state) => [state.conversation_id, state]));
	const decided = new Set(all<{ address: string }>("SELECT lower(address) AS address FROM sender_decisions").map((row) => row.address));
	const wroteTo = new Set(all<{ address: string }>("SELECT lower(address) AS address FROM recipient_interactions WHERE direction = 'sent'").map((row) => row.address));
	const newest = <T extends { date: string; id: string }>(rows: T[]) => [...rows].sort((a, b) => (a.date === b.date ? (a.id < b.id ? 1 : -1) : a.date < b.date ? 1 : -1))[0];
	const per = states.map((state) => {
		const own = mail.filter((each) => each.conversation === state.conversation_id);
		const received = newest(own.filter((each) => each.folder === "inbox"));
		const ours = newest(own.filter((each) => each.folder === "sent"));
		const live = newest(own.filter((each) => each.folder === "inbox" || each.folder === "sent"));
		const classification = received?.classification ? JSON.parse(received.classification) : {};
		return {
			id: state.conversation_id, state, received, ours, live, address: received?.sender ?? "",
			person: received ? (received.classification ? JSON.parse(received.classification).kind === "person" : received.category === "people") : false,
			critical: classification.critical === true, notice: ["urgent", "action"].includes(classification.notice),
			outreach: own.some((each) => each.folder === "inbox" && each.classification && JSON.parse(each.classification).outreach === true),
			weWrote: Boolean(ours),
		};
	});
	/** A sender's history here: whether we wrote to them or decided on them, when they first and last wrote. */
	const history = (address: string) => {
		const theirs = per.filter((each) => each.address === address && each.state.place === "inbox" && each.state.owed !== "them");
		const people = theirs.filter((each) => each.person);
		return {
			theirs, people,
			wrote: wroteTo.has(address) || people.some((each) => each.weWrote), decided: decided.has(address),
			first: mail.filter((each) => each.sender === address && each.folder === "inbox" && !["junk", "trash"].includes(placeOf.get(each.conversation)?.place ?? ""))
				.map((each) => Date.parse(each.date)).sort((a, b) => a - b)[0],
			last: people.map((each) => Date.parse(each.received!.date)).sort((a, b) => b - a)[0],
		};
	};
	return { per, history };
}

/**
 * The spec evaluated from scratch, from the mail and the state alone: no stored list, no incremental step. Each
 * conversation's facts come from its messages; a sender's from all of their mail in `box` and, for whether they are new,
 * in every one of the person's mailboxes (`boxes`).
 */
function oracle(box: Mailbox, now: string, boxes: Mailbox[] = [box]): Map<string, Expected> {
	const here = factsOf(box);
	const everywhere = boxes.map((each) => (each === box ? here : factsOf(each)));
	const sender = (address: string) => {
		const local = here.history(address);
		const histories = everywhere.map((each) => each.history(address));
		const firsts = histories.map((each) => each.first).filter((at) => at !== undefined);
		const lasts = histories.map((each) => each.last).filter((at) => at !== undefined);
		const noticeHolder = local.theirs.filter((each) => each.notice || each.critical)
			.sort((a, b) => (a.received!.date === b.received!.date ? (a.id < b.id ? -1 : 1) : a.received!.date < b.received!.date ? 1 : -1))[0];
		return {
			newSender: !histories.some((each) => each.wrote || each.decided) && histories.some((each) => each.people.some((person) => person.outreach))
				&& local.first !== undefined && local.last !== undefined && Math.max(...lasts) - Math.min(...firsts) <= FIRST_CONTACT_SPAN_MS,
			newestNotice: noticeHolder?.id ?? null,
		};
	};
	return new Map(here.per.map((each) => {
		const facts = sender(each.address);
		const input: ListFacts = {
			place: each.state.place, owed: each.state.owed, laterUntil: each.state.later_until, latestAt: each.live?.date ?? "",
			receivedAt: each.received?.date ?? null, oursAt: each.ours?.date ?? null, person: each.person, critical: each.critical, notice: each.notice,
			newestNotice: facts.newestNotice === each.id, newSender: facts.newSender && each.person,
		};
		const listed = listOf(input, now);
		// The message a row shows: what they wrote for an Inbox section, ours for Waiting, the newest otherwise.
		const shown = listed.list === "waiting" ? each.ours ?? each.live
			: (["needs-you", "new-senders", "everything-else"] as Membership[]).includes(listed.list) ? each.received ?? each.live : each.live;
		return [each.id, { list: listed.list, rank: listed.rank, sortAt: listed.sortAt, shownId: shown?.id ?? null }];
	}));
}

const placed = (expected: Map<string, Expected>) => new Map([...expected].map(([id, { list, rank, sortAt }]) => [id, { list, rank, sortAt }]));

/**
 * Every row of a list, page by page, through the same merge the API uses. `across` reads the way the API reads the
 * person's own mailboxes: whether a sender is new is asked of all of them.
 */
async function readAll(boxes: Mailbox[], list: ListName, limit = 7, between?: () => void, across = false) {
	const byId = new Map(boxes.map((box) => [box.me, box]));
	const read = async (mailboxId: string, requests: ListRequest[]) => byId.get(mailboxId)!.read(requests);
	const mailboxes = boxes.map((box) => box.me);
	const rows: MergedRow[] = [];
	let total = 0;
	for (let cursor: string | null = null, first = true; first || cursor; first = false) {
		const page = across
			? await withJudgedSenders(read, mailboxes, mailboxes, (judged) => readRowsPage(read, mailboxes, list, { cursor, limit, judged }))
			: await readRowsPage(read, mailboxes, list, { cursor, limit });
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
		const roll = Math.floor(next() * 6);
		const command: ConversationCommand = roll < 4 ? { kind: "place", place: (["inbox", "done", "junk", "trash"] as const)[roll]! }
			: { kind: "later", until: new Date(Date.parse(clock.now()) + (1 + Math.floor(next() * 96)) * 3_600_000).toISOString() };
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
			if (step % 8 === 0) assert.deepEqual(box.stored(), placed(oracle(box, clock.now())), `seed ${seed}, step ${step}`);
		}
		assert.deepEqual(box.stored(), placed(oracle(box, clock.now())), `seed ${seed}, end`);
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
		for (const list of ["needs-you", "everything-else", "done", "waiting", "later"] as const) {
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
	for (const list of [...INBOX_SECTIONS, "done", "junk", "later", "sent"] as ListName[]) {
		const first = await readAll(boxes, list, 4);
		const again = await readAll(boxes, list, 9);
		assert.deepEqual(first.rows.map(positionOf), again.rows.map(positionOf), `${list}: the same order at any page size`);
		const sorted = [...first.rows].sort((a, b) => comparePositions(list, positionOf(a), positionOf(b)));
		assert.deepEqual(first.rows.map(positionOf), sorted.map(positionOf), `${list}: the merge follows the list's order`);
		assert.equal(first.total, first.rows.length, `${list}: the merged count is the merged length`);
	}
	// Everything Else's sender lines: one line per sender across mailboxes, totals summed, the same at any page size.
	const read = async (mailboxId: string, requests: ListRequest[]) => boxes.find((box) => box.me === mailboxId)!.read(requests);
	const lines = async (limit: number) => {
		const all = [];
		for (let cursor: string | null = null, first = true; first || cursor; first = false) {
			const page = await readGroupsPage(read, boxes.map((box) => box.me), { cursor, limit });
			all.push(...page!.items);
			cursor = page!.nextCursor;
		}
		return all;
	};
	const small = await lines(2);
	assert.deepEqual(small, await lines(50));
	assert.equal(new Set(small.map((line) => line.key)).size, small.length, "one line per sender");
	const conversations = (await readAll(boxes, "everything-else")).rows;
	assert.equal(small.reduce((sum, line) => sum + line.count, 0), conversations.length, "the lines hold every conversation of Everything Else");
	mock.timers.reset();
});

test("across the person's mailboxes a sender is new only where none knows them and pitching where one saw a pitch, and a message that reached several (To, Cc or Bcc) is one row", async () => {
	for (const seed of [41, 42, 43, 44]) {
		const clock = clockAt("2026-10-01T09:00:00Z");
		const boxes = ["a@mailbox.example", "b@mailbox.example", "c@mailbox.example"].map((me) => mailbox(me, clock));
		const next = random(seed);
		const batches = new Map(boxes.map((box) => [box, [] as string[]]));
		let copies = 0;
		for (let step = 0; step < 300; step++) {
			if (next() < 0.15) {
				// One message to several of the mailboxes: the same Message-ID, addressed to each, landing a few ms apart.
				const reached = boxes.filter(() => next() < 0.7);
				if (reached.length < 2) continue;
				const who = SENDERS[Math.floor(next() * SENDERS.length)]!;
				const flags = { critical: !who.person && next() < 0.3, notice: !who.person && next() < 0.5 ? "action" as const : null, outreach: who.person && next() < 0.6 };
				const conversation = `s${Math.floor(next() * 12)}`;
				clock.advance(60_000);
				// However it reached them: each mailbox named on To or Cc, or none of them (Bcc).
				const how = next();
				const to = how < 0.35 ? reached.map((box) => box.me).join(", ") : how < 0.6 ? reached[0]!.me : "list@team.example";
				const copy = { messageId: `<copy-${++copies}@sender.example>`, to };
				reached.forEach((box, index) => box.receive(conversation, who, flags, { ...copy, lag: index * Math.floor(1 + next() * 300) }));
				for (const box of reached) box.settle();
			} else if (next() < 0.15) {
				// A cold sender: one mailbox may know them, another meet them, a third see their pitch.
				const cold = { address: `pitch${Math.floor(next() * 4)}@cold.example`, person: true };
				const box = boxes[Math.floor(next() * boxes.length)]!;
				// A pitch here, or the same sender writing plainly (nothing read as a pitch), or a note we send them.
				const roll = next();
				if (roll < 0.25) {
					// The same first-time sender to two mailboxes the same day: read as a pitch in one, plainly in the other.
					const other = boxes[(boxes.indexOf(box) + 1) % boxes.length]!;
					const fresh = { address: `first${step}@cold.example`, person: true };
					box.receive(`p${step}`, fresh, { outreach: true });
					other.receive(`q${step}`, fresh, {});
					other.settle();
				} else if (roll < 0.5) box.receive(`p${step}`, cold, { outreach: true });
				else if (roll < 0.8) box.receive(`q${step}`, cold, {});
				else box.send(`n${step}`, cold.address);
				box.settle();
			} else {
				const box = boxes[step % 3]!;
				randomStep(box, next, clock, batches.get(box)!);
			}
		}
		for (const box of boxes) box.settle();
		const now = clock.now();
		const expected = new Map(boxes.flatMap((box) => [...oracle(box, now, boxes)].map(([id, each]) => [`${box.me}/${id}`, { ...each, box }])));
		// One message, one row: its identity is its Message-ID, whichever mailboxes hold it in the list.
		const keyOf = (address: string) => {
			const { box, shownId } = expected.get(address)!;
			const shown = shownId ? box.db.prepare("SELECT message_id FROM emails WHERE id = ?").get(shownId) as { message_id: string } : null;
			return shown ? shown.message_id : address;
		};
		for (const list of PLACE_LISTS) {
			const { rows, total } = await readAll(boxes, list, 4, undefined, true);
			const got = rows.flatMap((row) => (row.copies ?? [{ mailboxId: row.mailboxId, conversationId: row.conversation_id }]).map((copy) => `${copy.mailboxId}/${copy.conversationId}`));
			const want = [...expected].filter(([, each]) => each.list === list).map(([address]) => address);
			assert.deepEqual(got.toSorted(), want.toSorted(), `${list}: every conversation the spec lists across the mailboxes, each once (seed ${seed})`);
			assert.equal(rows.length, new Set(want.map(keyOf)).size, `${list}: one row per message (seed ${seed})`);
			assert.equal(total, rows.length, `${list}: the count is the rows (seed ${seed})`);
		}
		const read = async (mailboxId: string, requests: ListRequest[]) => boxes.find((box) => box.me === mailboxId)!.read(requests);
		const mailboxes = boxes.map((box) => box.me);
		let counted = 0;
		for (let cursor: string | null = null, first = true; first || cursor; first = false) {
			const page = await withJudgedSenders(read, mailboxes, mailboxes, (judged) => readGroupsPage(read, mailboxes, { cursor, limit: 3, judged }));
			counted += page!.items.reduce((sum, line) => sum + line.count, 0);
			cursor = page!.nextCursor;
		}
		assert.equal(counted, (await readAll(boxes, "everything-else", 4, undefined, true)).rows.length, `sender lines count each message once (seed ${seed})`);
		assert.ok(copies > 0);
		mock.timers.reset();
	}
});
