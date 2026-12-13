import type { Env } from "../types.ts";
import { getMailboxStub } from "./email-helpers.ts";

/** An administrator's change for a mailbox outside its conversations (a teammate added, a password set), in that mailbox's log. */
export async function recordTeamActivity(env: Env, actorId: string, mailbox: string, action: string) {
	await getMailboxStub(env, mailbox).recordTeamEvent(action, { kind: "user", id: actorId });
}
