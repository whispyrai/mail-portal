import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { applySqliteMigrations, sqlStorage, transactions } from "../testing/sqlite-migrations.test.ts";
import { mailboxMigrations } from "./migrations.ts";
import { migrateMailbox, requestRestore, restoreMailbox, restoreRecordKey, type RestoreRecord } from "./migrate-mailbox.ts";

const ADDRESS = "sara@wiserchat.ai";
const ID = "id-of-sara";
const KEY = restoreRecordKey(ID);
const LAST = mailboxMigrations.at(-1)!.name;

/** A mailbox on the previous release (every migration but the last three), with storage that logs what it was asked. */
function mailbox(through = mailboxMigrations.length - 3) {
	const database = new DatabaseSync(":memory:");
	applySqliteMigrations(database, mailboxMigrations.slice(0, through));
	const log: string[] = [];
	const kv = new Map<string, unknown>();
	const bucket = new Map<string, string>();
	const migrated = () => (database.prepare("SELECT COUNT(*) AS n FROM d1_migrations").get() as { n: number }).n;
	const ctx = {
		id: { toString: () => ID },
		storage: {
			sql: sqlStorage(database),
			...transactions(database),
			kv: { get: (key: string) => kv.get(key), put: (key: string, value: unknown) => void kv.set(key, value) },
			async getCurrentBookmark() { log.push(`bookmark at ${migrated()}`); return `bookmark-${migrated()}`; },
			async onNextSessionRestoreBookmark(bookmark: string) { log.push(`restore ${bookmark}${bucket.has(KEY) ? " (held)" : ""}`); return "undo-bookmark"; },
		},
		abort(reason?: string) { log.push(`abort ${reason}`); },
	} as unknown as Parameters<typeof migrateMailbox>[0];
	const reminders = new DatabaseSync(":memory:");
	reminders.exec(`CREATE TABLE users (id TEXT PRIMARY KEY); INSERT INTO users VALUES ('u-sara'), ('u-omar'); ${readFileSync(new URL("../../migrations/0008_create_follow_up_reminders.sql", import.meta.url), "utf8")}`);
	const env = {
		DB: { prepare: (query: string) => ({ all: async () => ({ results: reminders.prepare(query).all() }) }) },
		MAILBOX: { idFromName: (name: string) => ({ toString: () => (name === ADDRESS ? ID : `id-of-${name}`) }) },
		BUCKET: {
			async get(key: string) { const body = bucket.get(key); return body === undefined ? null : { json: async () => JSON.parse(body) }; },
			async put(key: string, body: string) { bucket.set(key, body); },
			async head(key: string) { return bucket.has(key) ? {} : null; },
			async delete(key: string) { bucket.delete(key); },
		},
	} as unknown as Parameters<typeof migrateMailbox>[1];
	return { database, ctx, env, log, kv, bucket, migrated, through, reminders };
}

test("a mailbox keeps the bookmark from just before this release's migrations ran, and only one per release", async () => {
	const box = mailbox();
	await migrateMailbox(box.ctx, box.env);
	assert.deepEqual(box.log, [`bookmark at ${box.through}`]);
	assert.equal(box.migrated(), mailboxMigrations.length);
	assert.deepEqual(box.kv.get("migrations:bookmark"), { bookmark: `bookmark-${box.through}`, at: (box.kv.get("migrations:bookmark") as { at: string }).at, through: LAST });
	await migrateMailbox(box.ctx, box.env);
	assert.deepEqual(box.log, [`bookmark at ${box.through}`], "a migrated mailbox takes no new bookmark");
});

test("a new mailbox has nothing to go back to", async () => {
	const box = mailbox(0);
	await migrateMailbox(box.ctx, box.env);
	assert.deepEqual(box.log, []);
	assert.equal(await restoreMailbox(box.ctx, box.env, "admin"), false);
	assert.equal(box.bucket.size, 0);
});

test("a release whose migrations stopped part way keeps the bookmark from before its first one", async () => {
	const box = mailbox();
	box.kv.set("migrations:bookmark", { bookmark: "before-release", at: "then", through: LAST });
	await migrateMailbox(box.ctx, box.env);
	assert.deepEqual(box.log, []);
	assert.equal((box.kv.get("migrations:bookmark") as { bookmark: string }).bookmark, "before-release");
});

test("restoring records the hold first, restores to the bookmark and ends the session; the restored mailbox never migrates again", async () => {
	const box = mailbox();
	await migrateMailbox(box.ctx, box.env);
	assert.equal(await restoreMailbox(box.ctx, box.env, "admin-1"), true);
	assert.deepEqual(box.log.slice(1), [`restore bookmark-${box.through} (held)`, "abort restored to before its migrations"]);
	const record = JSON.parse(box.bucket.get(KEY)!) as RestoreRecord;
	assert.equal(record.by, "admin-1");
	assert.equal(record.undo, "undo-bookmark");
	assert.equal(record.bookmark?.bookmark, `bookmark-${box.through}`);

	// What the next session sees: the mailbox as it was at the bookmark.
	const restored = mailbox();
	restored.bucket.set(KEY, box.bucket.get(KEY)!);
	await assert.rejects(migrateMailbox(restored.ctx, restored.env), /held before this release's migrations/);
	assert.equal(restored.migrated(), restored.through, "nothing migrated");
	assert.deepEqual(restored.log, []);
});

test("a mailbox whose migrations stopped part way is restored when it is asked for, since it cannot open", async () => {
	const box = mailbox();
	box.kv.set("migrations:bookmark", { bookmark: "before-release", at: "then", through: LAST });
	box.bucket.set(KEY, JSON.stringify({ by: "admin-1" }));
	await assert.rejects(migrateMailbox(box.ctx, box.env), /held/);
	assert.deepEqual(box.log, ["restore before-release (held)", "abort restored to before its migrations"]);
	assert.equal((JSON.parse(box.bucket.get(KEY)!) as RestoreRecord).undo, "undo-bookmark");
	assert.equal(box.migrated(), box.through);
});

test("a restore the storage refuses leaves no hold behind", async () => {
	const box = mailbox();
	await migrateMailbox(box.ctx, box.env);
	box.ctx.storage.onNextSessionRestoreBookmark = async () => { throw new Error("This Durable Object's storage back-end does not implement point-in-time recovery."); };
	await assert.rejects(restoreMailbox(box.ctx, box.env, "admin-1"), /point-in-time recovery/);
	assert.equal(box.bucket.size, 0);
});

test("the administrator's restore answers what happened and leaves a hold only on a restored mailbox", async () => {
	const withStub = (box: ReturnType<typeof mailbox>, call: (by: string) => Promise<boolean>) =>
		({ ...box.env, MAILBOX: { idFromName: (name: string) => ({ toString: () => (name === ADDRESS ? ID : name) }), get: () => ({ restoreBeforeMigrations: call }) } }) as unknown as Parameters<typeof requestRestore>[0];

	const migrated = mailbox();
	await migrateMailbox(migrated.ctx, migrated.env);
	// The session ends as the restore is asked for, so the call itself fails.
	const env = withStub(migrated, async (by) => { await restoreMailbox(migrated.ctx, migrated.env, by); throw new Error("aborted"); });
	assert.deepEqual(await requestRestore(env, ADDRESS, "admin-1"), { status: "restored", at: (migrated.kv.get("migrations:bookmark") as { at: string }).at, undo: "undo-bookmark" });
	assert.deepEqual(await requestRestore(withStub(migrated, async () => { throw new Error("held"); }), ADDRESS, "admin-2"), { status: "restored", at: (migrated.kv.get("migrations:bookmark") as { at: string }).at, undo: "undo-bookmark" }, "asking again changes nothing");
	assert.equal((JSON.parse(migrated.bucket.get(KEY)!) as RestoreRecord).by, "admin-1");

	const fresh = mailbox(0);
	assert.deepEqual(await requestRestore(withStub(fresh, async () => false), ADDRESS, "admin-1"), { status: "new" });
	assert.equal(fresh.bucket.size, 0);

	const refused = mailbox();
	assert.deepEqual(await requestRestore(withStub(refused, async () => { throw new Error("does not implement point-in-time recovery"); }), ADDRESS, "admin-1"), { status: "failed", error: "does not implement point-in-time recovery" });
	assert.equal(refused.bucket.size, 0);
});

test("each active follow-up reminder of this mailbox comes into Later until its time, earliest first; none is lost", async () => {
	const box = mailbox(mailboxMigrations.findIndex((migration) => migration.name === "57_conversation_state"));
	const insert = box.database.prepare("INSERT INTO emails (id, thread_id, folder_id, date, sender, recipient, subject, body, read) VALUES (?, ?, ?, ?, ?, ?, 'Offer', 'Here is the offer.', 1)");
	insert.run("sent-1", "c-offer", "sent", "2026-12-01T09:00:00.000Z", ADDRESS, "client@example.com");
	insert.run("arch-1", "c-old", "archive", "2026-11-01T09:00:00.000Z", "client@example.com", ADDRESS);
	insert.run("in-1", "c-other", "inbox", "2026-12-01T10:00:00.000Z", "client@example.com", ADDRESS);
	const remind = box.reminders.prepare(`INSERT INTO follow_up_reminders (id, owner_user_id, mailbox_address, conversation_key, baseline_message_id, baseline_message_date,
		remind_at, state, resolution_reason, create_idempotency_key, create_fingerprint, create_result_json, created_at, updated_at, resolved_at)
		VALUES (?, ?, ?, ?, 'm', 0, ?, ?, ?, ?, 'f', '{}', 0, 0, ?)`);
	const at = (iso: string) => Date.parse(iso);
	remind.run("r1", "u-sara", ADDRESS, "c-offer", at("2026-12-20T09:00:00.000Z"), "active", null, "k1", null);
	remind.run("r2", "u-omar", ADDRESS, "c-offer", at("2026-12-18T09:00:00.000Z"), "active", null, "k2", null);
	remind.run("r3", "u-sara", ADDRESS, "c-old", at("2026-12-01T09:00:00.000Z"), "active", null, "k3", null);
	remind.run("r4", "u-sara", ADDRESS, "c-other", at("2026-12-19T09:00:00.000Z"), "completed", "inbound_reply", "k4", 1);
	remind.run("r5", "u-sara", "omar@wiserchat.ai", "c-other", at("2026-12-19T09:00:00.000Z"), "active", null, "k5", null);
	await migrateMailbox(box.ctx, box.env);
	assert.deepEqual(box.database.prepare("SELECT conversation_id AS id, place, later_until AS until FROM conversation_state ORDER BY 1").all().map((row) => ({ ...row })), [
		{ id: "c-offer", place: "later", until: "2026-12-18T09:00:00.000Z" },
		// Already due: it comes back to the Inbox as the mailbox wakes.
		{ id: "c-old", place: "later", until: "2026-12-01T09:00:00.000Z" },
		{ id: "c-other", place: "inbox", until: null },
	]);
	assert.equal(box.reminders.prepare("SELECT COUNT(*) AS n FROM follow_up_reminders WHERE state = 'active'").get()!.n, 4, "the D1 reminders stay for a restored mailbox");
	await migrateMailbox(box.ctx, box.env);
	assert.equal(box.migrated(), mailboxMigrations.length);
});
