import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { applySqliteMigrations, sqlStorage } from "../testing/sqlite-migrations.test.ts";
import { replayState } from "./events.ts";
import { MESSAGE_KINDS } from "./migrations-conversation-state.ts";
import { mailboxMigrations } from "./migrations.ts";
import { fromStateRow } from "./state.ts";

const ME = "contact@mailbox.example";
const FUTURE = "2027-03-01T09:00:00.000Z";
const LATER = "2027-02-01T09:00:00.000Z";

/** A mailbox as v15 left it: mail in every old folder, Later in both of its stores, a dismissed follow-up, old activity. */
function v15Mailbox() {
	const db = new DatabaseSync(":memory:");
	applySqliteMigrations(db, mailboxMigrations.slice(0, mailboxMigrations.findIndex((migration) => migration.name === "57_conversation_state")));
	let minute = 0;
	const mail = (id: string, conversation: string, folder: string, extra: Record<string, string | number | null> = {}) => {
		const ours = ["sent", "outbox"].includes(folder) || ["sent", "outbox"].includes(String(extra.previous_folder_id));
		const row = {
			id, thread_id: conversation, folder_id: folder, date: new Date(Date.parse("2026-12-01T09:00:00Z") + ++minute * 60_000).toISOString(),
			sender: ours ? ME : `${conversation}@client.example`, recipient: ours ? `${conversation}@client.example` : ME,
			subject: `About ${conversation}`, body: "Can you send the contract?", read: 1, ...extra,
		};
		db.prepare(`INSERT INTO emails (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`).run(...Object.values(row));
	};
	mail("in-1", "c-inbox", "inbox", { read: 0 });
	mail("arch-1", "c-archive", "archive");
	mail("mixed-old", "c-mixed", "archive");
	mail("mixed-new", "c-mixed", "inbox");
	mail("spam-1", "c-spam", "spam");
	mail("trash-1", "c-trash", "trash", { previous_folder_id: "inbox", trashed_at: "2026-12-02T00:00:00Z" });
	mail("trash-sent", "c-trash-sent", "trash", { previous_folder_id: "sent", trashed_at: "2026-12-02T00:00:00Z" });
	mail("snoozed-1", "c-snoozed", "snoozed", { snooze_source_folder_id: "inbox", snoozed_until: FUTURE });
	mail("later-1", "c-later", "inbox");
	mail("due-1", "c-due", "archive");
	mail("wait-1", "c-waiting", "sent", { body: "Here is the offer. Could you confirm by Friday?" });
	mail("dismissed-1", "c-dismissed", "sent", { body: "Here is the offer. Could you confirm by Friday?" });
	mail("draft-1", "c-inbox", "draft", { body: "Draft reply" });
	mail("draft-trashed", "c-inbox", "trash", { body: "Thrown away", previous_folder_id: "draft", trashed_at: "2026-12-02T00:00:00Z" });
	mail("draft-only-trashed", "c-draft-trashed", "trash", { body: "Thrown away too", previous_folder_id: "draft", trashed_at: "2026-12-02T00:00:00Z" });
	db.exec(`
		UPDATE conversations SET follow_up_dismissed_at = '2026-12-31T00:00:00Z' WHERE id = 'c-dismissed';
		INSERT INTO later (conversation_id, until, state, set_by, set_at) VALUES
			('c-later', '${LATER}', 'waiting', 'u-ibrahem', '2026-12-01T10:00:00Z'),
			('c-due', '2026-12-02T09:00:00Z', 'due', 'u-hesham', '2026-12-01T10:00:00Z');
		INSERT INTO activity_events VALUES
			('a1', 'user', 'u-hesham', 'conversation_archived', 'conversation', 'c-archive', '{"folderId":"inbox"}', '2026-12-01T11:00:00Z'),
			('a2', 'user', 'u-ibrahem', 'conversation_opened', 'conversation', 'c-inbox', NULL, '2026-12-01T11:01:00Z'),
			('a3', 'user', 'u-ibrahem', 'draft_created', 'email', 'draft-1', '{}', '2026-12-01T11:02:00Z'),
			('a4', 'user', 'u-hesham', 'email_updated', 'email', 'in-1', 'not json', '2026-12-01T11:03:00Z'),
			('a5', 'system', NULL, 'attachment_cleanup_queued', 'email', 'in-1', '{}', '2026-12-01T11:04:00Z');
	`);
	return db;
}

const count = (db: DatabaseSync, query: string) => Number((db.prepare(query).get() as { n: number }).n);

test("57 builds one state per conversation from where its mail was, and loses no mail", () => {
	const db = v15Mailbox();
	const messages = count(db, "SELECT COUNT(*) AS n FROM emails");
	applySqliteMigrations(db, mailboxMigrations);
	assert.equal(count(db, "SELECT COUNT(*) AS n FROM emails"), messages, "every message survives");

	const state = new Map(db.prepare("SELECT * FROM conversation_state").all().map((row) => [String(row.conversation_id), fromStateRow(row as never)]));
	const place = (id: string) => [state.get(id)?.place, state.get(id)?.laterUntil];
	assert.deepEqual(place("c-inbox"), ["inbox", null]);
	assert.deepEqual(place("c-archive"), ["done", null]);
	assert.deepEqual(place("c-mixed"), ["inbox", null], "mail still in the Inbox keeps the conversation there");
	assert.deepEqual(place("c-spam"), ["junk", null]);
	assert.deepEqual(place("c-trash"), ["trash", null]);
	assert.deepEqual(place("c-trash-sent"), ["trash", null]);
	assert.deepEqual(place("c-snoozed"), ["later", FUTURE], "Later from mail moved to Later");
	assert.deepEqual(place("c-later"), ["later", LATER], "Later from the later table");
	assert.deepEqual(place("c-due"), ["inbox", null], "a Later that came due is in the Inbox");
	assert.deepEqual(place("c-dismissed"), ["done", null], "a follow-up taken off Waiting on Them is Done");
	assert.deepEqual(place("c-waiting"), ["inbox", null]);
	assert.equal(state.get("c-inbox")?.owed, "us");
	assert.equal(state.get("c-waiting")?.owed, "them");
	assert.equal(state.get("c-inbox")?.read, false);
	assert.equal(state.get("c-archive")?.read, true);
	assert.equal(state.size, 11, "one state per conversation");

	const kinds = new Map(db.prepare("SELECT id, folder_id FROM emails").all().map((row) => [String(row.id), String(row.folder_id)]));
	assert.ok([...kinds.values()].every((kind) => (MESSAGE_KINDS as readonly string[]).includes(kind)), "a message's folder is its kind");
	assert.equal(kinds.get("trash-sent"), "sent");
	assert.equal(kinds.get("trash-1"), "inbox");
	assert.equal(kinds.get("snoozed-1"), "inbox");
	assert.equal(kinds.get("draft-1"), "draft");
	assert.equal(kinds.get("draft-trashed"), "_cancelled_outbound", "a draft moved to Trash is never a live draft again");
	assert.equal(kinds.get("draft-only-trashed"), "_cancelled_outbound");
	assert.equal(state.has("c-draft-trashed"), false, "a conversation of a thrown-away draft has no place");
	assert.deepEqual(db.prepare("SELECT id FROM folders ORDER BY id").all().map((row) => row.id), [...MESSAGE_KINDS].sort());

	assert.deepEqual(replayState(sqlStorage(db)), state, "the log alone gives the state");
	for (const gone of ["later", "snooze_reply_wake_queue"]) assert.equal(count(db, `SELECT COUNT(*) AS n FROM sqlite_master WHERE name = '${gone}'`), 0, gone);
	const columns = db.prepare("PRAGMA table_info(emails)").all().map((column) => column.name);
	for (const gone of ["previous_folder_id", "trashed_at", "snooze_source_folder_id", "snoozed_until"]) assert.ok(!columns.includes(gone), gone);
	assert.throws(() => db.exec("INSERT INTO emails (id, folder_id) VALUES ('x', 'archive')"), /kind/);
	db.close();
});

test("57 carries conversation activity into the log with its actors and keeps the rest of the trail", () => {
	const db = v15Mailbox();
	applySqliteMigrations(db, mailboxMigrations);
	const events = db.prepare("SELECT conversation_id, kind, actor_id, email_id, json_extract(command, '$.action') AS action FROM conversation_events WHERE batch LIKE 'history:%' ORDER BY at").all()
		.map((row) => [row.conversation_id, row.kind, row.actor_id, row.action]);
	assert.deepEqual(events, [
		["c-archive", "history", "u-hesham", "conversation_archived"],
		["c-inbox", "open", "u-ibrahem", "conversation_opened"],
		["c-inbox", "draft", "u-ibrahem", "draft_created"],
		["c-inbox", "history", "u-hesham", "email_updated"],
	]);
	assert.deepEqual(db.prepare("SELECT id FROM activity_events").all().map((row) => row.id), ["a5"], "the cleanup trail stays where it was");
	const later = db.prepare("SELECT actor_id, at FROM conversation_events WHERE kind = 'migrate' AND conversation_id = 'c-later'").get();
	assert.deepEqual({ ...later }, { actor_id: "u-ibrahem", at: "2026-12-01T10:00:00Z" }, "who set Later, and when, stays known");
	db.close();
});
