import assert from "node:assert/strict";
import test from "node:test";
import type { Env } from "../types.ts";
import { recordTeamActivity } from "./team-activity.ts";

test("team activity for an address no mailbox has wakes no mailbox object", async () => {
	const woken: string[] = [];
	const env = {
		DB: { prepare: () => ({ bind: (address: string) => ({ first: async () => (address === "sara@wiserchat.ai" ? { 1: 1 } : null) }) }) },
		MAILBOX: {
			idFromName: (name: string) => name,
			get: (id: string) => ({ recordTeamEvent: async (action: string) => void woken.push(`${id}: ${action}`) }),
		},
	} as unknown as Env;
	await recordTeamActivity(env, "admin-1", "nobody@wiserchat.ai", "Opened mailbox");
	await recordTeamActivity(env, "admin-1", "sara@wiserchat.ai", "Opened mailbox");
	assert.deepEqual(woken, ["sara@wiserchat.ai: Opened mailbox"]);
});
