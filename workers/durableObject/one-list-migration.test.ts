import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mailboxMigrations } from "./migrations.ts";
import { applySqliteMigrations } from "../testing/sqlite-migrations.test.ts";

const FORGED = JSON.stringify([{ key: "received", value: "from relay.example by cloudflare-email.net with ESMTP" }, { key: "authentication-results", value: "mx.cloudflare.net; dmarc=fail header.from=gmail.com" }]);

/** A mailbox as it stood before v12: custom folders, labels, stars, Suspicious mail and rules that used them. */
function before() {
	const db = new DatabaseSync(":memory:");
	applySqliteMigrations(db, mailboxMigrations.slice(0, mailboxMigrations.findIndex((migration) => migration.name === "54_one_list")));
	db.exec(`
		INSERT INTO folders (id, name) VALUES ('clients', 'Clients'), ('receipts', 'Receipts');
		INSERT INTO labels VALUES ('vip', 'VIP', 'vip', 'red', 'now', 'now');
	`);
	const mail = (id: string, folder: string, extra: Record<string, string | number> = {}) => {
		const row = { id, folder_id: folder, thread_id: id, subject: id, sender: `${id}@example.com`, recipient: "me@example.com", date: "2026-12-01T00:00:00Z", read: 1, ...extra };
		db.prepare(`INSERT INTO emails (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`).run(...Object.values(row));
	};
	mail("in-client-folder", "clients", { starred: 1 });
	mail("in-receipts", "receipts", { read: 0 });
	mail("starred-inbox", "inbox", { starred: 1 });
	mail("labelled-inbox", "inbox");
	mail("suspicious", "suspicious");
	mail("snoozed-from-custom", "snoozed", { snooze_source_folder_id: "clients", snoozed_until: "2027-01-01T00:00:00Z" });
	mail("forged", "inbox", { sender: "schneider.williams@gmail.com", raw_headers: FORGED });
	db.exec("INSERT INTO email_labels VALUES ('labelled-inbox', 'vip', 'now')");
	const rule = (id: string, actions: unknown[], folders: string[], labels: string[]) => {
		db.prepare(`INSERT INTO automation_rules (id, name, normalized_name, state, active_version, next_version, position, created_by, created_at, updated_by, updated_at)
			VALUES (?, ?, ?, 'enabled', 1, 2, ?, 'u', 'now', 'u', 'now')`).run(id, id, id, rule.count++);
		db.prepare(`INSERT INTO automation_rule_versions VALUES (?, 1, 1, ?, ?, 'u', 'now')`)
			.run(id, JSON.stringify({ match: { from: ["x@example.com"] }, actions }), "f".repeat(64));
		for (const folder of folders) db.prepare("INSERT INTO automation_rule_folder_refs VALUES (?, 1, ?)").run(id, folder);
		for (const label of labels) db.prepare("INSERT INTO automation_rule_label_refs VALUES (?, 1, ?)").run(id, label);
	};
	rule.count = 0;
	rule("file-clients", [{ kind: "move_to_folder", folderId: "clients" }, { kind: "apply_labels", labelIds: ["vip"] }], ["clients"], ["vip"]);
	rule("star-only", [{ kind: "star" }], [], []);
	rule("archive", [{ kind: "move_to_folder", folderId: "archive" }], ["archive"], []);
	return db;
}

/** Through v15: the state 54 left, before 57 turned folders into message kinds and conversation state. */
const THROUGH_V15 = mailboxMigrations.slice(0, mailboxMigrations.findIndex((migration) => migration.name === "57_conversation_state"));

const one = <T>(db: DatabaseSync, query: string, ...args: string[]) => db.prepare(query).get(...args) as T;
const all = <T>(db: DatabaseSync, query: string) => db.prepare(query).all() as T[];

test("54_one_list loses no mail: custom folders land in Archive, Suspicious and forged mail in Junk, starred and labelled mail stay", () => {
	const db = before();
	const count = one<{ n: number }>(db, "SELECT COUNT(*) AS n FROM emails").n;
	applySqliteMigrations(db, THROUGH_V15);
	assert.equal(one<{ n: number }>(db, "SELECT COUNT(*) AS n FROM emails").n, count, "every message survives");
	const folder = (id: string) => one<{ folder_id: string }>(db, "SELECT folder_id FROM emails WHERE id = ?", id).folder_id;
	assert.equal(folder("in-client-folder"), "archive");
	assert.equal(folder("in-receipts"), "archive");
	assert.equal(folder("starred-inbox"), "inbox");
	assert.equal(folder("labelled-inbox"), "inbox");
	assert.equal(folder("suspicious"), "spam");
	assert.equal(folder("forged"), "spam");
	assert.equal(folder("snoozed-from-custom"), "snoozed");
	assert.equal(one<{ snooze_source_folder_id: string }>(db, "SELECT snooze_source_folder_id FROM emails WHERE id = 'snoozed-from-custom'").snooze_source_folder_id, "archive");
	assert.deepEqual(all<{ id: string }>(db, "SELECT id FROM folders ORDER BY id").map((row) => row.id),
		["_cancelled_outbound", "archive", "draft", "inbox", "outbox", "sent", "snoozed", "spam", "trash"]);
	assert.equal(one<{ name: string }>(db, "SELECT name FROM folders WHERE id = 'spam'").name, "Junk");
	for (const table of ["labels", "email_labels", "automation_rule_label_refs", "automation_run_label_refs", "resource_create_operations"]) {
		assert.equal(one<{ n: number }>(db, "SELECT COUNT(*) AS n FROM sqlite_master WHERE name = ?", table).n, 0, `${table} is gone`);
	}
	assert.ok(!all<{ name: string }>(db, "PRAGMA table_info(emails)").some((column) => column.name === "starred"));
	db.close();
});

test("54_one_list keeps rules that archive, turns filing into archiving, and drops rules left with nothing to do", () => {
	const db = before();
	applySqliteMigrations(db, THROUGH_V15);
	assert.deepEqual(all<{ id: string }>(db, "SELECT id FROM automation_rules ORDER BY id").map((row) => row.id), ["archive", "file-clients"]);
	const actions = (id: string) => JSON.parse(one<{ definition_json: string }>(db, "SELECT definition_json FROM automation_rule_versions WHERE rule_id = ?", id).definition_json).actions;
	assert.deepEqual(actions("file-clients"), [{ kind: "move_to_folder", folderId: "archive" }]);
	assert.deepEqual(actions("archive"), [{ kind: "move_to_folder", folderId: "archive" }]);
	assert.equal(all(db, "SELECT name FROM sqlite_master WHERE name LIKE 'automation_%_refs'").length, 0);
	db.close();
});

test("54_one_list adds the brief line, the outreach answer and sender decisions", () => {
	const db = before();
	applySqliteMigrations(db, THROUGH_V15);
	const columns = all<{ name: string }>(db, "PRAGMA table_info(conversations)").map((column) => column.name);
	for (const name of ["brief_line", "brief_line_email_id", "outreach"]) assert.ok(columns.includes(name), name);
	db.exec("INSERT INTO sender_decisions VALUES ('Maulik@Studio.example', 'blocked', 'now')");
	assert.equal(one<{ decision: string }>(db, "SELECT decision FROM sender_decisions WHERE address = ?", "maulik@studio.example").decision, "blocked");
	assert.throws(() => db.exec("INSERT INTO sender_decisions VALUES ('a@b.example', 'maybe', 'now')"), /CHECK/);
	db.close();
});
