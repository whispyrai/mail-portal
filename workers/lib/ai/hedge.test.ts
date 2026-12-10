import assert from "node:assert/strict";
import { test } from "node:test";
import { firstUsable } from "./hedge.ts";

test("a slow primary starts one hedge, and resolving the hedge cancels the primary pipeline", async () => {
	let abandoned: AbortSignal | undefined;
	const value = await firstUsable({
		delay: 5, budget: 200,
		primary: (signal) => { abandoned = signal; return new Promise(() => {}); },
		backup: async () => "checked",
	});
	assert.equal(value, "checked");
	assert.equal(abandoned?.aborted, true);
});

test("an invalid primary can trigger an immediate backup, and a fast primary avoids the extra call", async () => {
	const failure = new Error("invalid");
	let calls = 0;
	const input = {
		delay: 1_000, budget: 200,
		primary: async () => { throw failure; },
		backup: async (_signal: AbortSignal, reason?: unknown) => { calls++; assert.equal(reason, failure); return "backup"; },
	};
	assert.equal(await firstUsable(input), "backup");
	assert.equal(await firstUsable({ ...input, primary: async () => "primary" }), "primary");
	assert.equal(calls, 1);
});

test("a deadline and caller cancellation never release unchecked content", async () => {
	const pending = () => new Promise<never>(() => {});
	await assert.rejects(firstUsable({ primary: pending, backup: pending, delay: 2, budget: 10 }), { name: "TimeoutError" });
	const aborted = new AbortController();
	const work = firstUsable({ primary: pending, backup: pending, delay: 5, budget: 200, signal: aborted.signal });
	aborted.abort(new DOMException("User took over", "AbortError"));
	await assert.rejects(work, { name: "AbortError" });
});

test("with three attempts, a rejected answer and a slow hedge still leave a third try", async () => {
	const seen: unknown[] = [];
	const value = await firstUsable({
		delay: 5, budget: 500, attempts: 3,
		primary: async () => { throw new Error("invalid"); },
		backup: (_signal, failure) => {
			seen.push(failure);
			return seen.length === 1 ? new Promise<never>(() => {}) : Promise.resolve("third");
		},
	});
	assert.equal(value, "third");
	assert.equal(seen.length, 2);
});
