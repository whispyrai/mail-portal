import { classifyMessage } from "../lib/classify-message.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import type { ConversationCommand, ConversationState } from "../../shared/conversation-state.ts";
import { applySqliteMigrations, sqlStorage } from "../testing/sqlite-migrations.test.ts";
import { apply, settleQueued } from "./commands.ts";
import { conversationPath, listOfFolder } from "../../app/lib/mail-path.ts";
import { buildMailSearchPlan } from "../lib/mail-search.ts";
import { buildPushPayload } from "../lib/push/payload.ts";
import { appendEvent, readActivity, readAdminActivity, replayState } from "./events.ts";
import { readLists } from "./list-engine.ts";
import { placeInLists } from "./membership.ts";
import { mailboxMigrations } from "./migrations.ts";
import { fromStateRow, locationOf, messageNamedBy } from "./state.ts";

/**
 * G1's invariant nets. Any command followed by its Undo restores every touched conversation exactly (state and each
 * message's read flag), over random sequences on random conversations; folding the event log reproduces the state
 * table; nothing but apply() can write a conversation's state or move a message out of its kind.
 */
const ME = "contact@mailbox.example";
const PERSON = { kind: "user" as const, id: "u-hesham" };
const SYSTEM = { kind: "system" as const };

function random(seed: number) {
	return () => {
		seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
		let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function mailbox() {
	const db = new DatabaseSync(":memory:");
	applySqliteMigrations(db, mailboxMigrations);
	const sql = sqlStorage(db);
	let clock = Date.parse("2026-12-01T09:00:00Z");
	let serial = 0;
	const insert = db.prepare(`INSERT INTO emails (id, thread_id, folder_id, date, sender, recipient, subject, body, read, classification, category)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
	const message = (conversation: string, folder: "inbox" | "sent", other: string, body: string) => {
		const id = `m${++serial}`;
		clock += 60_000;
		const [sender, recipient] = folder === "inbox" ? [other, ME] : [ME, other];
		const subject = "About " + conversation;
		const classification = classifyMessage({ sender, subject, body }, folder === "sent");
		insert.run(id, conversation, folder, new Date(clock).toISOString(), sender, recipient, subject, body, folder === "sent" ? 1 : 0,
			JSON.stringify(classification), classification.kind === "person" ? "people" : "updates");
		apply(sql, { actor: folder === "sent" ? PERSON : SYSTEM, command: { kind: "arrive", emailId: id, arrival: folder === "inbox" ? "received" : "sent" }, conversationIds: [conversation] });
		return id;
	};
	const states = () => new Map(db.prepare("SELECT conversation_id, place, owed, read FROM conversation_state ORDER BY conversation_id").all()
		.map((row) => [String(row.conversation_id), fromStateRow(row as never)]));
	const snapshot = () => ({
		states: [...states()],
		read: db.prepare("SELECT id, read FROM emails ORDER BY id").all().map((row) => `${row.id}:${row.read}`),
	});
	return { db, sql, message, states, snapshot, now: () => new Date(clock).toISOString() };
}

/** Five conversations that cover every kind of state: owed us, owed them, owed nobody, machine mail, and one already answered. */
function seeded() {
	const m = mailbox();
	m.message("buyer", "inbox", "sara@buyers.example", "Is Sunday free for a viewing?");
	m.message("lead", "sent", "omar@lead.example", "Here is the price list you asked for. Can we talk Tuesday?");
	m.message("deal", "inbox", "ali@deal.example", "We sign Thursday.");
	m.message("deal", "sent", "ali@deal.example", "Great, see you then. Please bring the deposit cheque?");
	m.message("deal", "inbox", "ali@deal.example", "Will do. Should I bring the ID copies too?");
	m.message("news", "inbox", "newsletter@noreply.example", "This week in property.");
	m.message("thanks", "sent", "rana@client.example", "Thank you for the meeting.");
	m.message("thanks", "inbox", "rana@client.example", "Thanks to you!");
	return m;
}

const CONVERSATIONS = ["buyer", "lead", "deal", "news", "thanks"];

function randomCommand(next: () => number): ConversationCommand {
	const pick = Math.floor(next() * 6);
	if (pick < 4) return { kind: "place", place: (["inbox", "done", "junk", "trash"] as const)[pick]! };
	return { kind: "read", read: pick === 4 };
}

const someOf = (next: () => number) => CONVERSATIONS.filter(() => next() < 0.45).concat(CONVERSATIONS[Math.floor(next() * CONVERSATIONS.length)]!);

test("any command followed by its Undo restores every conversation exactly, read flags included", () => {
	const m = seeded();
	const next = random(20261213);
	for (let trial = 0; trial < 400; trial++) {
		const before = m.snapshot();
		const done = apply(m.sql, { actor: PERSON, command: randomCommand(next), conversationIds: someOf(next) });
		apply(m.sql, { actor: PERSON, command: { kind: "undo", batch: done.batch }, conversationIds: [] });
		assert.deepEqual(m.snapshot(), before, `trial ${trial}`);
		// Leave the mailbox somewhere new for the next trial.
		apply(m.sql, { actor: PERSON, command: randomCommand(next), conversationIds: someOf(next) });
	}
});

test("a random sequence undone newest first returns to where it started", () => {
	for (let run = 0; run < 60; run++) {
		const m = seeded();
		const next = random(run + 1);
		const start = m.snapshot();
		const batches: string[] = [];
		for (let step = 0, steps = 1 + Math.floor(next() * 8); step < steps; step++) {
			batches.push(apply(m.sql, { actor: PERSON, command: randomCommand(next), conversationIds: someOf(next) }).batch);
		}
		for (const batch of batches.reverse()) apply(m.sql, { actor: PERSON, command: { kind: "undo", batch }, conversationIds: [] });
		assert.deepEqual(m.snapshot(), start, `run ${run}`);
	}
});

test("Mark All Read leaves unread the mail that arrived after the click, and its one Undo puts every conversation back", () => {
	const m = seeded();
	const all = [...m.states().keys()];
	const before = m.snapshot();
	const through = Number(m.db.prepare("SELECT MAX(sequence) AS sequence FROM mailbox_changes").get()!.sequence);
	m.message("buyer", "inbox", "sara@buyers.example", "Actually, Saturday?");
	const done = apply(m.sql, { actor: PERSON, command: { kind: "read", read: true, through }, conversationIds: all });
	assert.deepEqual([...m.states()].filter(([, state]) => !state.read).map(([id]) => id), ["buyer"]);
	assert.deepEqual(m.db.prepare("SELECT id FROM emails WHERE read = 0").all().map((row) => row.id), ["m9"], "its older message is read, the new one is not");
	apply(m.sql, { actor: PERSON, command: { kind: "undo", batch: done.batch }, conversationIds: [] });
	assert.deepEqual(m.snapshot().read.slice(0, -1), before.read);
});

test("Team Health reads one line for each thing an administrator did, with how many conversations it covered", () => {
	const m = seeded();
	const lines = () => readAdminActivity(m.sql, [PERSON.id], null, null, 100).filter(({ action }) => action !== "sent" && action !== "replied")
		.map(({ action, detail, conversations, subject }) => [action, detail, conversations, subject]);
	const all = [...m.states().keys()];
	apply(m.sql, { actor: PERSON, command: { kind: "read", read: true }, conversationIds: all, batch: "all-read", at: "2027-01-01T00:00:00.000Z" });
	apply(m.sql, { actor: PERSON, command: { kind: "undo", batch: "all-read" }, conversationIds: [], batch: "undo-all-read", at: "2027-01-01T00:01:00.000Z" });
	apply(m.sql, { actor: PERSON, command: { kind: "place", place: "done" }, conversationIds: ["buyer"], batch: "one", at: "2027-01-01T00:02:00.000Z" });
	const unread = 4;
	assert.deepEqual(lines(), [["place:done", null, 1, "About buyer"], ["undo", null, unread, lines()[1]![3]], ["read", null, unread, lines()[2]![3]]]);

	const decide = (decision: "blocked" | null, at: string) => appendEvent(m.sql, {
		conversationId: null, batch: "block", kind: "team", actor: PERSON, emailId: null, command: { kind: "sender", address: "a@b.example", decision },
		before: null, after: null, inverse: null, undoes: null, at,
	});
	decide("blocked", "2027-01-01T00:03:00.000Z");
	apply(m.sql, { actor: PERSON, command: { kind: "place", place: "junk" }, conversationIds: ["news", "deal"], batch: "block", at: "2027-01-01T00:03:00.000Z" });
	decide(null, "2027-01-01T00:04:00.000Z");
	apply(m.sql, { actor: PERSON, command: { kind: "undo", batch: "block" }, conversationIds: [], batch: "undo-block", at: "2027-01-01T00:04:00.000Z" });
	assert.deepEqual(lines().slice(0, 2).map(([action, detail]) => [action, detail]), [["sender", null], ["sender", "blocked"]], "blocking a sender is one line, and so is its Undo");
	assert.equal(lines().length, 5);
});

test("mail in Junk says a person reported it only when one did", () => {
	const m = seeded();
	const trust = () => {
		const [junk] = readLists(m.sql, [{ kind: "rows", list: "junk", after: null, limit: 50 }]);
		assert.ok(junk?.kind === "rows");
		return Object.fromEntries(junk.rows.map((row) => [row.conversation_id, row.sender_trust]));
	};
	const place = (place: "inbox" | "junk", id: string, batch: string) => apply(m.sql, { actor: PERSON, command: { kind: "place", place }, conversationIds: [id], batch });
	place("junk", "deal", "report");
	appendEvent(m.sql, { conversationId: null, batch: "block", kind: "team", actor: PERSON, emailId: null, command: { kind: "sender", address: "newsletter@noreply.example", decision: "blocked" }, before: null, after: null, inverse: null, undoes: null, at: m.now() });
	m.db.prepare("INSERT INTO sender_decisions (address, decision, decided_at) VALUES ('newsletter@noreply.example', 'blocked', ?), ('ali@deal.example', 'blocked', ?)").run(m.now(), m.now());
	place("junk", "news", "block");
	apply(m.sql, { actor: SYSTEM, command: { kind: "place", place: "junk" }, conversationIds: ["buyer"] });
	const said = { deal: "reported", news: "blocked", buyer: "junk" };
	assert.deepEqual(trust(), said);
	const { batch } = place("inbox", "news", "back");
	apply(m.sql, { actor: PERSON, command: { kind: "undo", batch }, conversationIds: [] });
	assert.deepEqual(trust(), said, "an Undo that puts it back in Junk reports nothing");
});

test("mail that was in Junk before the log began, with no report recorded, is plain Junk", () => {
	const m = mailbox();
	m.db.prepare("INSERT INTO emails (id, thread_id, folder_id, date, sender, recipient, subject, body, read) VALUES ('old', 'old', 'inbox', ?, 'promo@old.example', ?, 'Win', 'Win', 1)").run(m.now(), ME);
	const after = { place: "junk" as const, owed: "nobody" as const, read: true };
	const seq = appendEvent(m.sql, { conversationId: "old", batch: "57_conversation_state", kind: "migrate", actor: SYSTEM, emailId: null, command: { kind: "migrate" }, before: null, after, inverse: null, undoes: null, at: m.now() });
	m.db.prepare("INSERT INTO conversation_state (conversation_id, place, owed, read, seq) VALUES ('old', 'junk', 'nobody', 1, ?)").run(seq);
	placeInLists(m.sql, ["old"]);
	const [junk] = readLists(m.sql, [{ kind: "rows", list: "junk", after: null, limit: 50 }]);
	assert.ok(junk?.kind === "rows");
	assert.deepEqual(junk.rows.map((row) => row.sender_trust), ["junk"]);
});

test("Undo leaves alone a conversation that changed since, and an Undo is itself in the log", () => {
	const m = seeded();
	const done = apply(m.sql, { actor: PERSON, command: { kind: "place", place: "done" }, conversationIds: ["buyer", "deal"] });
	m.message("buyer", "inbox", "sara@buyers.example", "Actually, Saturday?");
	apply(m.sql, { actor: PERSON, command: { kind: "undo", batch: done.batch }, conversationIds: [] });
	assert.equal(m.states().get("buyer")!.place, "inbox", "the new mail brought it back; Undo has nothing to restore");
	assert.equal(m.states().get("deal")!.place, "inbox", "Undo put the untouched one back");
	const log = m.db.prepare("SELECT kind, undoes FROM conversation_events WHERE conversation_id = 'deal' ORDER BY seq DESC LIMIT 2").all();
	assert.deepEqual(log.map((row) => row.kind), ["place", "place"]);
	assert.ok(log[0]!.undoes, "the Undo names the event it undoes");
});

test("folding the event log reproduces conversation_state after arrivals, commands and Undo", () => {
	const m = seeded();
	const next = random(7);
	for (let step = 0; step < 300; step++) {
		const roll = next();
		const conversation = CONVERSATIONS[Math.floor(next() * CONVERSATIONS.length)]!;
		if (roll < 0.2) m.message(conversation, next() < 0.5 ? "inbox" : "sent", "sara@buyers.example", "One more thing.");
		else if (roll < 0.3) {
			const batch = m.db.prepare("SELECT batch FROM conversation_events WHERE inverse IS NOT NULL ORDER BY random() LIMIT 1").get()?.batch;
			if (batch) apply(m.sql, { actor: PERSON, command: { kind: "undo", batch: String(batch) }, conversationIds: [] });
		} else apply(m.sql, { actor: PERSON, command: randomCommand(next), conversationIds: someOf(next) });
		assert.deepEqual(replayState(m.sql), m.states(), `step ${step}`);
	}
});

test("owed follows who wrote last: us, them, or nobody", () => {
	const m = seeded();
	const owed = (id: string) => m.states().get(id)!.owed;
	assert.equal(owed("buyer"), "us", "their question, not yet triaged");
	assert.equal(owed("lead"), "them", "our ask to a person, unanswered");
	assert.equal(owed("deal"), "us", "they wrote last, with a question");
	assert.equal(owed("thanks"), "nobody", "they wrote last, and it needs nothing");
	assert.equal(owed("news"), "nobody", "machine mail");
	const reply = m.message("lead", "inbox", "omar@lead.example", "Tuesday works. What time suits you?");
	assert.equal(owed("lead"), "us", "their answer turns it around");
	m.db.prepare("UPDATE emails SET classification = json_set(classification, '$.label', 'fyi') WHERE id = ?").run(reply);
	apply(m.sql, { actor: SYSTEM, command: { kind: "settle", reason: "label" }, conversationIds: ["lead"] });
	assert.equal(owed("lead"), "nobody", "triage says it needs nothing");
});

test("facts that change outside apply() (a send accepted, triage) queue their conversation and settle through it", () => {
	const m = seeded();
	settleQueued(m.sql);
	const owed = (id: string) => m.states().get(id)!.owed;
	// Two of our sends in one conversation leave the Outbox in one statement, as the provider accepts them.
	m.db.exec(`INSERT INTO emails (id, thread_id, folder_id, date, sender, recipient, subject, body, read) VALUES
		('q1', 'quote', 'outbox', '2026-12-02T09:00:00Z', '${ME}', 'nour@client.example', 'Quote', 'Can you confirm the quote?', 1),
		('q2', 'quote', 'outbox', '2026-12-02T09:01:00Z', '${ME}', 'nour@client.example', 'Quote', 'And the delivery date?', 1)`);
	for (const id of ["q1", "q2"]) apply(m.sql, { actor: PERSON, command: { kind: "arrive", emailId: id, arrival: "sent" }, conversationIds: ["quote"] });
	m.db.exec("UPDATE emails SET folder_id = 'sent' WHERE thread_id = 'quote'");
	m.db.prepare("UPDATE emails SET classification = json_set(classification, '$.label', 'fyi') WHERE thread_id = 'buyer'").run();
	assert.deepEqual(m.db.prepare("SELECT conversation_id FROM conversation_settle_queue ORDER BY 1").all().map((row) => row.conversation_id), ["buyer", "quote"]);
	settleQueued(m.sql, "message");
	assert.equal(owed("quote"), "them");
	assert.equal(owed("buyer"), "nobody", "triage says it needs nothing");
	assert.equal(m.db.prepare("SELECT COUNT(*) AS n FROM conversation_settle_queue").get()!.n, 0);
	assert.deepEqual(replayState(m.sql), m.states());
});

test("a reply in another conversation answers ours there too", () => {
	const m = seeded();
	assert.equal(m.states().get("lead")!.owed, "them");
	m.message("elsewhere", "inbox", "omar@lead.example", "Replying from my phone: Tuesday works.");
	assert.equal(m.states().get("lead")!.owed, "nobody");
});

test("mail arriving brings a conversation back from Done and Trash; Junk keeps it", () => {
	const m = seeded();
	const place = (id: string) => m.states().get(id)!.place;
	for (const away of ["done", "trash"] as const) {
		apply(m.sql, { actor: PERSON, command: { kind: "place", place: away }, conversationIds: ["buyer"] });
		m.message("buyer", "inbox", "sara@buyers.example", "Hello?");
		assert.equal(place("buyer"), "inbox", away);
	}
	apply(m.sql, { actor: PERSON, command: { kind: "place", place: "junk" }, conversationIds: ["news"] });
	m.message("news", "inbox", "newsletter@noreply.example", "Next week in property.");
	assert.equal(place("news"), "junk");
});

test("nothing but apply() writes a conversation's state, and a message never leaves its kind", () => {
	const m = seeded();
	assert.throws(() => m.db.prepare("UPDATE conversation_state SET place = 'done' WHERE conversation_id = 'buyer'").run(), /only through apply/);
	assert.throws(() => m.db.prepare("INSERT INTO conversation_state (conversation_id, place, owed, read, seq) VALUES ('x', 'inbox', 'us', 0, 1)").run(), /only through apply/);
	assert.throws(() => m.db.prepare("DELETE FROM conversation_state WHERE conversation_id = 'buyer'").run(), /keeps its state/);
	assert.throws(() => m.db.prepare("DELETE FROM conversation_events").run(), /append-only/);
	for (const place of ["archive", "trash", "spam", "snoozed"]) {
		assert.throws(() => m.db.prepare("UPDATE emails SET folder_id = ? WHERE id = 'm1'").run(place), /kind/, place);
		assert.throws(() => m.db.prepare("INSERT INTO emails (id, folder_id) VALUES ('x', ?)").run(place), /kind/, place);
	}
	assert.throws(() => m.db.prepare("UPDATE emails SET folder_id = 'sent' WHERE id = 'm1'").run(), /kind/, "received mail stays received");

	// The same holds in the source: only commands.ts (and the migrations that build its rows) writes the table.
	const root = fileURLToPath(new URL("../../", import.meta.url));
	const writes = /\b(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|UPDATE|DELETE\s+FROM|REPLACE\s+INTO)\s+conversation_state\b/i;
	const files = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
		const path = join(dir, name);
		return statSync(path).isDirectory() ? (name === "node_modules" ? [] : files(path)) : /\.(?:ts|tsx|mjs)$/.test(name) && !/\.test\./.test(name) ? [path] : [];
	});
	const writers = ["app", "workers", "shared"].flatMap((dir) => files(join(root, dir)))
		.filter((path) => writes.test(readFileSync(path, "utf8"))).map((path) => relative(root, path)).sort();
	assert.deepEqual(writers, ["workers/durableObject/commands.ts", "workers/durableObject/migrations-conversation-state.ts", "workers/durableObject/migrations-inbox-by-date.ts"]);
});

test("one conversation id round-trips through its list row, link, search hit, notification and draft", () => {
	const m = seeded();
	const first = m.db.prepare("SELECT id FROM emails WHERE thread_id = 'deal' ORDER BY date LIMIT 1").get()!.id as string;
	const newest = m.db.prepare("SELECT id FROM emails WHERE thread_id = 'deal' ORDER BY date DESC LIMIT 1").get()!.id as string;
	m.db.prepare(`INSERT INTO emails (id, thread_id, folder_id, date, sender, recipient, subject, body, read)
		VALUES ('draft-deal', 'deal', 'draft', ?, ?, 'ali@deal.example', 'Re: About deal', 'Yes, bring them.', 1)`).run(m.now(), ME);
	apply(m.sql, { actor: PERSON, command: { kind: "draft", emailId: "draft-deal" }, conversationIds: ["deal"] });
	apply(m.sql, { actor: PERSON, command: { kind: "place", place: "done" }, conversationIds: ["deal"] });

	// The list row of Done.
	const [done] = readLists(m.sql, [{ kind: "rows", list: "done", after: null, limit: 50 }]);
	const row = done.kind === "rows" && done.rows.find((each) => each.conversation_id === "deal");
	assert.ok(row, "Done lists the conversation");
	// A notification names a message; its link resolves to the conversation where it is now, as does any message's link.
	const clickUrl = buildPushPayload({ emailId: newest, mailboxId: ME, fromAddress: "ali@deal.example", icon: "/i.png", badge: "/b.png" }).clickUrl;
	const notified = decodeURIComponent(clickUrl.split("/").at(-1)!);
	for (const emailId of [notified, first]) {
		const location = locationOf(m.sql, emailId)!;
		assert.deepEqual([location.conversationId, location.folderId], ["deal", "done"]);
		assert.equal(conversationPath(listOfFolder(location.folderId), ME, location.conversationId), `/done/${encodeURIComponent(ME)}/deal`);
	}
	// A search hit, grouped by conversation.
	const plan = buildMailSearchPlan({ terms: ["deposit"], groupByConversation: true });
	assert.deepEqual(m.db.prepare(plan.dataSql).all(...plan.dataParams).map((hit) => hit.conversation_id), ["deal"]);
	// The draft opens as itself but belongs to the same conversation, and teammates see "has a draft" on that id.
	assert.deepEqual({ ...locationOf(m.sql, "draft-deal") }, { emailId: "draft-deal", folderId: "draft", conversationId: "deal" });
	assert.ok(readActivity(m.sql, Date.parse(m.now())).rows.some((each) => each.kind === "draft" && each.conversationId === "deal"));
	// The link's id opens the conversation even though no message carries it: its newest message.
	assert.equal(messageNamedBy(m.sql, "deal"), newest);
	assert.equal(messageNamedBy(m.sql, first), first);
});
