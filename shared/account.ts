export const THEMES = ["system", "light", "dark"] as const;
export type Theme = (typeof THEMES)[number];

/** Which mail one device is pushed for one mailbox. `needs_reply` is People mail only. */
export const NOTIFICATION_SCOPES = ["all", "needs_reply", "off"] as const;
export type NotificationScope = (typeof NOTIFICATION_SCOPES)[number];

/** Local wall-clock window, HH:MM 24-hour, in an IANA time zone. May cross midnight. */
export interface QuietHours {
	start: string;
	end: string;
	timeZone: string;
}

export interface AccountPreferences {
	theme: Theme;
	quietHours: QuietHours | null;
}

export interface AccountPasskey {
	id: string;
	createdAt: number;
}

export interface AccountResponse {
	preferences: AccountPreferences;
	passkeys: AccountPasskey[];
}

export interface UpdatePreferencesRequest {
	theme?: Theme;
	quietHours?: QuietHours | null;
}

export interface ChangePasswordRequest {
	currentPassword: string;
	newPassword: string;
}

export interface NotificationScopeResponse {
	subscriptionId: string;
	scope: NotificationScope;
}

export type UpdateNotificationScopeRequest = NotificationScopeResponse;

export type AccountErrorCode = "INVALID" | "WRONG_PASSWORD" | "NOT_FOUND";

export interface AccountError {
	error: string;
	code: AccountErrorCode;
}
