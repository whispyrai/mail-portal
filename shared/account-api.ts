import type { AccountPreferences, AccountResponse, NotificationScope, NotificationScopeResponse, UpdatePreferencesRequest } from "./account.ts";
import { apiRequest } from "./api-request.ts";

/** Settings → Account, Notifications and Appearance. */
export const accountApi = {
	get: () => apiRequest<AccountResponse>("GET", "/api/v1/account"),
	updatePreferences: (input: UpdatePreferencesRequest) => apiRequest<AccountPreferences>("PUT", "/api/v1/account/preferences", input),
	changePassword: (currentPassword: string, newPassword: string) => apiRequest<void>("POST", "/api/v1/account/password", { currentPassword, newPassword }),
	signOutOthers: () => apiRequest<void>("POST", "/api/v1/account/sign-out-others"),
	removePasskey: (id: string) => apiRequest<void>("DELETE", `/api/v1/account/passkeys/${encodeURIComponent(id)}`),
	notificationScope: (mailboxId: string, subscriptionId: string) =>
		apiRequest<NotificationScopeResponse>("GET", `/api/v1/mailboxes/${encodeURIComponent(mailboxId)}/notification-scope?subscriptionId=${encodeURIComponent(subscriptionId)}`),
	setNotificationScope: (mailboxId: string, subscriptionId: string, scope: NotificationScope) =>
		apiRequest<NotificationScopeResponse>("PUT", `/api/v1/mailboxes/${encodeURIComponent(mailboxId)}/notification-scope`, { subscriptionId, scope }),
};
