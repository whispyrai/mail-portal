import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { Env } from "../types.ts";
import { sqliteD1 } from "../testing/sqlite-d1.mjs";
import { createSemanticEmbeddingRunner } from "./semantic-provider.ts";
import { SemanticIndexDeferredError } from "./semantic-index-runtime.ts";

function fixture(response: unknown, reviewUsd?: number) {
	const db = new DatabaseSync(":memory:");
	db.exec(readFileSync(new URL("../../migrations/0004_create_ai_cost_controls.sql", import.meta.url), "utf8"));
	db.exec(readFileSync(new URL("../../migrations/0025_create_ai_inference_leases.sql", import.meta.url), "utf8"));
	db.exec(readFileSync(new URL("../../migrations/0018_add_ai_usage_neurons.sql", import.meta.url), "utf8"));
	let calls = 0;
	const env = {
		DB: sqliteD1(db), BRAND: "whispyr", AI_COST_REVIEW_USD: reviewUsd, AI_COST_ALERT_USD: 0.000001,
		AI: { async run() { calls += 1; return response; } },
	} as unknown as Env;
	return { db, calls: () => calls, embed: createSemanticEmbeddingRunner(env, { feature: "semantic_message_index", mailboxId: "team@example.com" }) };
}

test("semantic embedding settles actual tokens from one batched inference and caches the vectors", async () => {
	const f = fixture({ data: [[1, 0], [0, 1]], meta: { cost_metric_name_1: "input_tokens", cost_metric_value_1: 5 } });
	const texts = ["hello", "أهلاً"];
	assert.deepEqual(await f.embed(texts), [[1, 0], [0, 1]]);
	assert.deepEqual(await f.embed(texts), [[1, 0], [0, 1]]);
	assert.equal(f.calls(), 1);
	const booked = f.db.prepare("SELECT model,prompt_tokens,neurons,state FROM ai_usage_events WHERE state='completed'").all();
	assert.equal(booked[0].model, "@cf/baai/bge-m3");
	assert.equal(booked[0].prompt_tokens, 5);
	assert.equal(booked[0].neurons, 5 * 1075 / 1e6);
});

test("semantic embedding never dispatches when the budget guard blocks", async () => {
	const f = fixture({ data: [[1]] }, 0.000002);
	await assert.rejects(f.embed(["contract timing ".repeat(100)]), SemanticIndexDeferredError);
	assert.equal(f.calls(), 0);
});

test("malformed vectors are charged as observed provider work but are never cached", async () => {
	const f = fixture({ data: [[1, 2]] });
	await assert.rejects(f.embed(["one", "two"]), /unexpected vector count/);
	await assert.rejects(f.embed(["one", "two"]), /unexpected vector count/);
	assert.equal(f.calls(), 2);
	const booked = f.db.prepare("SELECT count(*) AS calls FROM ai_usage_events WHERE state='completed'").get();
	assert.equal(booked?.calls, 2);
});
