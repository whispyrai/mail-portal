import type {
	AccountPreferences,
	NotificationScope,
	QuietHours,
	Theme,
} from "../../shared/account.ts";

type PreferencesRow = {
	theme: Theme;
	quiet_start: string | null;
	quiet_end: string | null;
	time_zone: string | null;
};

export async function readUserPreferences(
	db: D1Database,
	userId: string,
): Promise<AccountPreferences> {
	const row = await db
		.prepare("SELECT theme, quiet_start, quiet_end, time_zone FROM user_preferences WHERE user_id = ?")
		.bind(userId)
		.first<PreferencesRow>();
	if (!row) return { theme: "system", quietHours: null };
	return {
		theme: row.theme,
		quietHours: row.quiet_start === null
			? null
			: { start: row.quiet_start, end: row.quiet_end!, timeZone: row.time_zone! },
	};
}

export async function writeUserPreferences(
	db: D1Database,
	userId: string,
	preferences: AccountPreferences,
): Promise<void> {
	const quiet = preferences.quietHours;
	await db
		.prepare(
			`INSERT INTO user_preferences (user_id, theme, quiet_start, quiet_end, time_zone, updated_at)
			 VALUES (?1, ?2, ?3, ?4, ?5, ?6)
			 ON CONFLICT(user_id) DO UPDATE SET theme = ?2, quiet_start = ?3, quiet_end = ?4,
			   time_zone = ?5, updated_at = ?6`,
		)
		.bind(userId, preferences.theme, quiet?.start ?? null, quiet?.end ?? null, quiet?.timeZone ?? null, Date.now())
		.run();
}

/**
 * Whether one device alerts for one mailbox: what was chosen for it, else what the person chose everywhere else, so
 * someone who turned alerts off stays off when their device is registered for one more mailbox.
 */
export async function readNotificationScope(
	db: D1Database,
	key: { userId: string; mailboxId: string; subscriptionId: string },
): Promise<NotificationScope> {
	const row = await db
		.prepare(
			`SELECT COALESCE(
				(SELECT scope = 'off' FROM push_notification_scopes WHERE user_id = ?1 AND mailbox_id = ?2 AND subscription_id = ?3),
				(SELECT MIN(scope = 'off') FROM push_notification_scopes WHERE user_id = ?1)) AS off`,
		)
		.bind(key.userId, key.mailboxId, key.subscriptionId)
		.first<{ off: number | null }>();
	return row?.off ? "off" : "all";
}

export async function writeNotificationScope(
	db: D1Database,
	key: { userId: string; mailboxId: string; subscriptionId: string },
	scope: NotificationScope,
): Promise<void> {
	await db
		.prepare(
			`INSERT INTO push_notification_scopes (user_id, mailbox_id, subscription_id, scope, updated_at)
			 VALUES (?1, ?2, ?3, ?4, ?5)
			 ON CONFLICT(user_id, mailbox_id, subscription_id) DO UPDATE SET scope = ?4, updated_at = ?5`,
		)
		.bind(key.userId, key.mailboxId, key.subscriptionId, scope, Date.now())
		.run();
}

/** True when `nowMs` falls inside the window, read on the wall clock of its time zone. */
export function inQuietHours(quiet: QuietHours | null, nowMs: number): boolean {
	if (!quiet) return false;
	const local = new Intl.DateTimeFormat("en-GB", {
		timeZone: quiet.timeZone,
		hour: "2-digit",
		minute: "2-digit",
		hourCycle: "h23",
	}).format(nowMs);
	return quiet.start < quiet.end
		? local >= quiet.start && local < quiet.end
		: local >= quiet.start || local < quiet.end;
}
