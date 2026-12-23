import type { NotificationScope, QuietHours } from "../../../shared/account.ts";
import { inQuietHours, readNotificationScope, readUserPreferences } from "../user-preferences.ts";
import type { PushOutboxSql } from "./outbox.ts";
import { ALERT_PUSH_PREFIX } from "./types.ts";

export type PushDeliveryTarget = {
	targetUserId: string;
	subscriptionId: string;
	mailboxId: string;
	emailId: string;
};

/**
 * One outbox pass's answer to "does this person want this push on this device now": any mail whose conversation is in
 * the Inbox, unless they turned this device off. Quiet hours drop every push; alerts ignore the rest. Reads are cached
 * for the pass.
 */
export function pushDeliveryPreferences(input: {
	db: D1Database;
	sql: PushOutboxSql;
	now: () => number;
}): (target: PushDeliveryTarget) => Promise<boolean> {
	const quiet = new Map<string, Promise<QuietHours | null>>();
	const scopes = new Map<string, Promise<NotificationScope>>();
	return async (target) => {
		if (!quiet.has(target.targetUserId)) {
			quiet.set(
				target.targetUserId,
				readUserPreferences(input.db, target.targetUserId).then((p) => p.quietHours),
			);
		}
		if (inQuietHours(await quiet.get(target.targetUserId)!, input.now())) return false;
		if (target.emailId.startsWith(ALERT_PUSH_PREFIX)) return true;
		const key = `${target.targetUserId}\n${target.mailboxId}\n${target.subscriptionId}`;
		if (!scopes.has(key)) {
			scopes.set(key, readNotificationScope(input.db, {
				userId: target.targetUserId,
				mailboxId: target.mailboxId,
				subscriptionId: target.subscriptionId,
			}));
		}
		if (await scopes.get(key) === "off") return false;
		return [...input.sql.exec(
			"SELECT 1 FROM emails e JOIN conversation_state s ON s.conversation_id = COALESCE(e.thread_id, e.id) WHERE e.id = ? AND s.place = 'inbox'",
			target.emailId,
		)].length > 0;
	};
}
