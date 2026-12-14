import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { sqliteD1 } from "../../testing/sqlite-d1.mjs";
import { acquireAiLease } from "./lease.ts";

test("a waiter reads while the lease is held, claims it once let go, and letting go clears dead holders' leases", async () => {
	const database = new DatabaseSync(":memory:");
	database.exec(readFileSync(new URL("../../../migrations/0025_create_ai_inference_leases.sql", import.meta.url), "utf8"));
	database.prepare("INSERT INTO ai_inference_leases VALUES ('abandoned', 'dead', ?)").run(Date.now() - 1);
	const d1 = sqliteD1(database);
	let writes = 0;
	const db = { ...d1, prepare: (query: string) => { if (/^\s*INSERT/u.test(query)) writes++; return d1.prepare(query); } } as unknown as D1Database;
	const first = await acquireAiLease(db, "key");
	const second = acquireAiLease(db, "key");
	await new Promise((resolve) => setTimeout(resolve, 1_000));
	assert.equal(writes, 2);
	await first.release();
	await (await second).release();
	assert.equal(writes, 3);
	assert.deepEqual(database.prepare("SELECT cache_key FROM ai_inference_leases").all(), []);
});
