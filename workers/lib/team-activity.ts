import type { Env } from "../types.ts";

export async function recordTeamActivity(env: Env, actorId: string, mailbox: string, action: string) {
	await env.DB.prepare("INSERT INTO team_activity (id, actor_id, mailbox, action, created_at) VALUES (?, ?, ?, ?, ?)")
		.bind(crypto.randomUUID(), actorId, mailbox, action, Date.now()).run();
}

