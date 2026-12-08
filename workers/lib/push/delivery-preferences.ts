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
 * One outbox pass's answer to "does this person want this push on this device now".
 * Quiet hours drop every push; alerts ignore the device's scope. Reads are cached for the pass.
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
		const scope = await scopes.get(key)!;
		if (scope !== "needs_reply") return scope === "all";
		const [email] = [...input.sql.exec<{ category: string }>(
			"SELECT category FROM emails WHERE id = ?",
			target.emailId,
		)];
		return email?.category === "people";
	};
}
