import { classifyMessage } from "../classify-message.ts";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { Env } from "../../types.ts";
import { sqliteD1 } from "../../testing/sqlite-d1.mjs";
import { COMPANY_NOTES } from "../prompts.ts";

export function fixture(responses: unknown[]) {
	const database = new DatabaseSync(":memory:");
	database.exec(readFileSync(new URL("../../../migrations/0004_create_ai_cost_controls.sql", import.meta.url), "utf8"));
	database.exec(readFileSync(new URL("../../../migrations/0018_add_ai_usage_neurons.sql", import.meta.url), "utf8"));
	database.exec(readFileSync(new URL("../../../migrations/0020_ai_usage_neurons_all_models.sql", import.meta.url), "utf8"));
	database.exec(readFileSync(new URL("../../../migrations/0025_create_ai_inference_leases.sql", import.meta.url), "utf8"));
	const objects = new Map<string, string>();
	let calls = 0;
	const prompts: unknown[] = [];
	const env = {
		BRAND: "whispyr", DB: sqliteD1(database), BUCKET: {
			async get(key: string) { return objects.has(key) ? { json: async () => JSON.parse(objects.get(key)!) } : null; },
			async put(key: string, value: string) { objects.set(key, value); },
		},
		AI: { async run(_model: string, input: unknown) {
			prompts.push(input);
			if (calls >= responses.length) throw new Error("Unexpected inference");
			return { response: responses[calls++], usage: { prompt_tokens: 300, completion_tokens: 25 } };
		} },
	} as unknown as Env;
	return { env, database, prompts, calls: () => calls };
}

export const mailboxId = "writer@our-company.example";
export const actorUserId = "writer";
export const draftInput = { mailboxId, actorUserId, examples: [], shared: false,
	signature: "", company: COMPANY_NOTES.whispyr,
	request: { kind: "reply" as const, conversationId: "one" } };
export function storedMail<T extends Parameters<typeof classifyMessage>[0]>(mail: T) {
	return { ...mail, classification: classifyMessage(mail) };
}
export const thread = [storedMail({ id: "one", sender: "prospect@example.com", subject: "Demo", body: "Can we discuss the CRM?" })];