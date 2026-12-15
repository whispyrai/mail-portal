import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("saved views migration keeps personal views after mailbox access revocation", () => {
  const sql = readFileSync(
    new URL("../../migrations/0007_create_saved_views.sql", import.meta.url),
    "utf8",
  );

  assert.match(sql, /CREATE TABLE saved_views/i);
  assert.match(
    sql,
    /owner_user_id TEXT NOT NULL REFERENCES users\(id\) ON DELETE CASCADE/i,
  );
  assert.match(sql, /mailbox_address TEXT NOT NULL/i);
  assert.doesNotMatch(sql, /mailbox_address[^\n]+REFERENCES mailboxes/i);
  assert.match(sql, /filter_json TEXT NOT NULL/i);
  assert.match(sql, /sort_column TEXT NOT NULL/i);
  assert.match(sql, /sort_direction TEXT NOT NULL/i);
  assert.match(sql, /UNIQUE \(owner_user_id, mailbox_address, name\)/i);
});

test("migration 0026 renames a view's retired list ids to the list's own name, once", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE users (id TEXT PRIMARY KEY); INSERT INTO users VALUES ('usr_1')");
  db.exec(readFileSync(new URL("../../migrations/0007_create_saved_views.sql", import.meta.url), "utf8"));
  const insert = db.prepare(
    `INSERT INTO saved_views (id, owner_user_id, mailbox_address, name, filter_json, sort_column, sort_direction, created_at, updated_at)
     VALUES (?, 'usr_1', 'support@example.com', ?, ?, 'date', 'DESC', 1, 1)`,
  );
  insert.run("done", "Old done", '{"folder":"archive"}');
  insert.run("junk", "Old junk", '{"folder":"spam","searchQuery":"invoice in:snoozed"}');
  insert.run("search", "Searched", '{"searchQuery":"in:archive from:sam"}');
  insert.run("kept", "Inbox", '{"folder":"inbox"}');
  const migrate = () =>
    db.exec(readFileSync(new URL("../../migrations/0026_saved_views_one_vocabulary.sql", import.meta.url), "utf8"));
  const views = () =>
    db.prepare("SELECT id, filter_json AS filter, updated_at AS updatedAt FROM saved_views ORDER BY id").all().map((row) => ({ ...row }));

  migrate();
  const once = views();
  assert.deepEqual(
    once.map(({ id, filter }) => ({ id, filter: JSON.parse(String(filter)) })),
    [
      { id: "done", filter: { folder: "done" } },
      { id: "junk", filter: { folder: "junk", searchQuery: "invoice in:later" } },
      { id: "kept", filter: { folder: "inbox" } },
      { id: "search", filter: { searchQuery: "in:done from:sam" } },
    ],
  );
  assert.equal(once.find((view) => view.id === "kept")?.updatedAt, 1);
  migrate();
  assert.deepEqual(views(), once);
  db.close();
});
