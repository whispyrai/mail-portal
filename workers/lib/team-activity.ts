import type { Env } from "../types.ts";
import { getMailboxStub } from "./email-helpers.ts";

/**
 * An administrator's change for a mailbox outside its conversations (a teammate added, a password set), in that
 * mailbox's log. An address no mailbox has records nothing: waking its object would create one.
 */
export async function recordTeamActivity(env: Env, actorId: string, mailbox: string, action: string) {
	if (!(await env.DB.prepare("SELECT 1 FROM mailboxes WHERE id = ?").bind(mailbox).first())) return;
	await getMailboxStub(env, mailbox).recordTeamEvent(action, { kind: "user", id: actorId });
}
