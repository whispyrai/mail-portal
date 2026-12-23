import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { applySqliteMigrations, sqlStorage } from "../testing/sqlite-migrations.test.ts";
import { apply } from "./commands.ts";
import { replayState } from "./events.ts";
import { readLists } from "./list-engine.ts";
import { mailboxMigrations } from "./migrations.ts";
import { fromStateRow } from "./state.ts";

const ME = "contact@mailbox.example";
const BEFORE = mailboxMigrations.slice(0, mailboxMigrations.findIndex((migration) => migration.name === "64_inbox_by_date"));

type Row = { conversation: string; folder: "inbox" | "sent"; date: string; place?: "inbox" | "later" | "done" | "junk" | "trash"; read?: 0 | 1 };
/** Mail in every place the release before kept, some of it waiting in Later. */
const MAIL: Row[] = [
	{ conversation: "older", folder: "inbox", date: "2026-12-01T09:00:00.000Z" },
	{ conversation: "waits", folder: "inbox", date: "2026-12-05T09:00:00.000Z", place: "later" },
	{ conversation: "ours-waits", folder: "sent", date: "2026-12-04T09:00:00.000Z", place: "later" },
	{ conversation: "ours", folder: "sent", date: "2026-12-06T09:00:00.000Z" },
	{ conversation: "filed", folder: "inbox", date: "2026-12-02T09:00:00.000Z", place: "done" },
	{ conversation: "fake", folder: "inbox", date: "2026-12-02T10:00:00.000Z", place: "junk" },
	{ conversation: "thrown", folder: "inbox", date: "2026-12-02T11:00:00.000Z", place: "trash" },
	{ conversation: "newest", folder: "inbox", date: "2026-12-07T09:00:00.000Z", read: 0 },
];

/** One message as the release before stores it. */
function arriveAt63(db: DatabaseSync, { conversation, folder, date, place = "inbox", read = 1 }: Row) {
	const [sender, recipient] = folder === "inbox" ? [`${conversation}@client.example`, ME] : [ME, `${conversation}@client.example`];
	db.prepare("INSERT INTO emails (id, thread_id, folder_id, date, sender, recipient, subject, body, read) VALUES (?, ?, ?, ?, ?, ?, 'Hello', 'Hello?', ?)")
		.run(`m-${conversation}`, conversation, folder, date, sender!, recipient!, read);
	const until = place === "later" ? "2027-02-01T09:00:00.000Z" : null;
	const { seq } = db.prepare(`INSERT INTO conversation_events (conversation_id, batch, kind, actor_kind, email_id, command, after, at)
		VALUES (?, ?, 'arrive', 'system', ?, '{}', ?, ?) RETURNING seq`).get(conversation, `b-${conversation}`, `m-${conversation}`,
		JSON.stringify({ place, owed: "nobody", read: read === 1, laterUntil: until }), date) as { seq: number };
	db.prepare("INSERT INTO conversation_state (conversation_id, place, owed, read, later_until, seq) VALUES (?, ?, 'nobody', ?, ?, ?)").run(conversation, place, read, until, seq);
}

function mailboxAt63() {
	const db = new DatabaseSync(":memory:");
	applySqliteMigrations(db, BEFORE);
	for (const row of MAIL) arriveAt63(db, row);
	return db;
}

const rows = (db: DatabaseSync, query: string) => db.prepare(query).all().map((row) => ({ ...row }));
const listed = (db: DatabaseSync, list: "inbox" | "done" | "junk" | "trash" | "sent") => {
	const [answer] = readLists(sqlStorage(db), [{ kind: "rows", list, after: null, limit: 50 }]);
	assert.ok(answer?.kind === "rows");
	return answer.rows.map((row) => row.conversation_id);
};

test("64 lists every conversation once, newest received first, and what waited in Later is in the Inbox, unread", () => {
	const db = mailboxAt63();
	applySqliteMigrations(db, mailboxMigrations);

	assert.deepEqual(listed(db, "inbox"), ["newest", "waits", "older"]);
	assert.deepEqual([listed(db, "done"), listed(db, "junk"), listed(db, "trash")], [["filed"], ["fake"], ["thrown"]]);
	assert.deepEqual(listed(db, "sent"), ["ours", "ours-waits"], "one where only we wrote reads in Sent");
	assert.deepEqual(rows(db, "SELECT conversation_id AS id, read FROM conversation_state WHERE read = 0 ORDER BY 1"), [{ id: "newest", read: 0 }, { id: "waits", read: 0 }]);
	assert.deepEqual(rows(db, "SELECT COUNT(*) AS n, COUNT(DISTINCT conversation_id) AS each FROM conversation_lists"), [{ n: MAIL.length, each: MAIL.length }]);
	assert.deepEqual(rows(db, "SELECT COUNT(*) AS n FROM emails"), [{ n: MAIL.length }], "no message is lost");

	const states = new Map(rows(db, "SELECT * FROM conversation_state").map((row) => [String((row as { conversation_id: string }).conversation_id), fromStateRow(row as never)]));
	assert.deepEqual(replayState(sqlStorage(db)), states, "the log alone still gives the state");
	assert.throws(() => db.exec("UPDATE conversation_state SET place = 'done' WHERE conversation_id = 'older'"), /only through apply/);
	assert.throws(() => db.exec("DELETE FROM conversation_state"), /keeps its state/);
	assert.deepEqual(rows(db, "SELECT name FROM sqlite_master WHERE sql LIKE '%later%'"), [], "nothing of Later is left in the schema");
});

test("a fresh mailbox runs every migration and lists its first message", () => {
	const db = new DatabaseSync(":memory:");
	applySqliteMigrations(db, mailboxMigrations);
	db.exec(`INSERT INTO emails (id, thread_id, folder_id, date, sender, recipient, subject, read) VALUES ('m', 'c', 'inbox', '2026-12-08T09:00:00.000Z', 'a@b.example', '${ME}', 'Code', 0)`);
	apply(sqlStorage(db), { actor: { kind: "system" }, command: { kind: "arrive", emailId: "m", arrival: "received" }, conversationIds: ["c"] });
	assert.deepEqual(listed(db, "inbox"), ["c"]);
});

/** What the release that goes back runs after its own 63: the schema of 64, then the one before it again. */
const GOING_BACK = [
	{ name: "64_inbox_by_date", sql: mailboxMigrations.at(-1)!.sql },
	{ name: "65_ranked_inbox_again", sql: readFileSync(new URL("../../scripts/back-to-sorted-inbox.sql", import.meta.url), "utf8") },
];

test("going back takes a mailbox at 63 and one at 64 through 64 and 65, keeps every message and state, and mail still arrives", () => {
	const schema = (db: DatabaseSync) => rows(db, "SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type, name")
		.map((row) => `${String(row.type)} ${String(row.name)} ${String(row.sql).replace(/\s+/g, " ")}`);
	const states = (db: DatabaseSync) => rows(db, "SELECT conversation_id, place, owed, read, seq FROM conversation_state ORDER BY 1");
	const before = schema(mailboxAt63());

	const at63 = mailboxAt63();
	const at64 = mailboxAt63();
	applySqliteMigrations(at64, mailboxMigrations);
	const upgraded = states(at64);
	const sql = sqlStorage(at64);
	at64.exec(`INSERT INTO emails (id, thread_id, folder_id, date, sender, recipient, subject, read) VALUES ('m-since', 'since', 'inbox', '2026-12-08T09:00:00.000Z', 'a@b.example', '${ME}', 'Since', 0)`);
	apply(sql, { actor: { kind: "system" }, command: { kind: "arrive", emailId: "m-since", arrival: "received" }, conversationIds: ["since"] });
	apply(sql, { actor: { kind: "user", id: "u" }, command: { kind: "place", place: "done" }, conversationIds: ["older"] });

	for (const { db, kept, mail } of [{ db: at63, kept: upgraded, mail: MAIL.length }, { db: at64, kept: states(at64), mail: MAIL.length + 1 }]) {
		applySqliteMigrations(db, [...BEFORE, ...GOING_BACK]);
		assert.deepEqual(schema(db), before, "the schema the release before reads and writes");
		assert.deepEqual(states(db), kept);
		assert.deepEqual(rows(db, "SELECT COUNT(*) AS n FROM emails"), [{ n: mail }]);
		assert.deepEqual(rows(db, "SELECT COUNT(*) AS n FROM conversation_lists"), [{ n: 0 }], "its own 59 lists them");
		arriveAt63(db, { conversation: "after", folder: "inbox", date: "2026-12-09T09:00:00.000Z", read: 0 });
		assert.deepEqual(rows(db, "SELECT place, read FROM conversation_state WHERE conversation_id = 'after'"), [{ place: "inbox", read: 0 }]);
	}
});
