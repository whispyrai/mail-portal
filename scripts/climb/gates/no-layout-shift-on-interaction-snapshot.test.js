// S1's live invariant: on real mail, in Chromium and WebKit, at 1440x900 and 390x844, nothing a person can press moves
// more than 1 px while late content lands (a Brief, a draft, a teammate, pictures, toasts, a selection bar), Back finds
// the list where it was, and a phone row keeps the sender's name. Run by foundation-invariants (S1) and by G24.
// The snapshot is CLIMB_GATES_SNAPSHOT, else ~/climb/mail/snapshots/real-v3; without one it is skipped, not passed.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createContext } from "../lib/context.mjs";
import { runLayoutContract } from "../lib/layout-contract.mjs";
import { work } from "../lib/runtime.mjs";

const snapshot = process.env.CLIMB_GATES_SNAPSHOT ?? join(homedir(), "climb/mail/snapshots/real-v3");
// The snapshot is real mail: the app is built for the brand's own buckets, where its mail lives (state.mjs).
process.env.CLIMB_GATES_REAL_SNAPSHOT ??= "1";

test("no interaction target moves under the pointer", { skip: !existsSync(snapshot) && `no snapshot at ${snapshot}`, timeout: 60 * 60_000 }, async () => {
	const ctx = createContext({ evidence: join(work, "s1-net"), snapshot, log: (line) => console.error(`  ${line}`) });
	try {
		const world = await ctx.world();
		const outcomes = await runLayoutContract({
			app: world,
			engines: ["chromium", "webkit"],
			log: ctx.log,
			newContext: async (engine, options) => {
				const { page, context } = await ctx.page(world, { engine, ...options });
				await page.close();
				return context;
			},
		});
		assert.ok(outcomes.length > 0, "the contract ran no flow");
		assert.deepEqual(outcomes.filter((outcome) => !outcome.ok).map((outcome) => `${outcome.name}: ${outcome.why}`), []);
	} finally {
		await ctx.close();
	}
});
