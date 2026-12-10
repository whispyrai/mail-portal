import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { Env } from "../../types.ts";
import { sqliteD1 } from "./sqlite-d1.mjs";
import { COMPANY_NOTES } from "../prompts.ts";

export const claimCheck = (input: unknown) => String((input as { messages?: { content: string }[] }).messages?.[0]?.content).startsWith("You check a draft reply");

export function fixture(responses: unknown[], claims: unknown[] = []) {
	const database = new DatabaseSync(":memory:");
	database.exec(readFileSync(new URL("../../../migrations/0004_create_ai_cost_controls.sql", import.meta.url), "utf8"));
	database.exec(readFileSync(new URL("../../../migrations/0018_add_ai_usage_neurons.sql", import.meta.url), "utf8"));
	database.exec(readFileSync(new URL("../../../migrations/0020_ai_usage_neurons_all_models.sql", import.meta.url), "utf8"));
	const objects = new Map<string, string>();
	let calls = 0;
	const prompts: unknown[] = [];
	const env = {
		BRAND: "whispyr", DB: sqliteD1(database), BUCKET: {
			async get(key: string) { return objects.has(key) ? { json: async () => JSON.parse(objects.get(key)!) } : null; },
			async put(key: string, value: string) { objects.set(key, value); },
		},
		AI: { async run(_model: string, input: unknown) {
			if (claimCheck(input)) return { response: claims.shift() ?? { unsupported: [] }, usage: { prompt_tokens: 300, completion_tokens: 10 } };
			prompts.push(input);
			if (calls >= responses.length) throw new Error("Unexpected inference");
			return { response: responses[calls++], usage: { prompt_tokens: 300, completion_tokens: 25 } };
		} },
	} as unknown as Env;
	return { env, database, prompts, calls: () => calls };
}

export const reply = (body: string, sources: string[] = [], proof: { source: string; quote: string }[] = []) => ({ body, sources, proof });

export const mailboxId = "writer@example.com";
export const actorUserId = "writer";
export const draftInput = { mailboxId, actorUserId, examples: [], voice: null, shared: false,
	signature: "", company: COMPANY_NOTES.whispyr,
	request: { kind: "reply" as const, conversationId: "one" } };
export const thread = [{ id: "one", sender: "prospect@example.com", subject: "Demo", body: "Can we discuss the CRM?" }];