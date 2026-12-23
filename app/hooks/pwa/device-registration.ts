import type { NotificationScope } from "../../../shared/account.ts";

export type DeviceKeys = { endpoint: string; keys: { p256dh: string; auth: string } };

/** What the server needs to reach this browser; null when the browser gave less. */
function keysOf(subscription: Pick<PushSubscription, "toJSON">): DeviceKeys | null {
	const { endpoint, keys } = subscription.toJSON();
	return endpoint && keys?.p256dh && keys.auth ? { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } } : null;
}

/** The mailboxes that took this device, and the ones among them whose alerts are stored as off for it. */
export type DeviceMailboxes = { registered: string[]; off: string[] };

/** Register this browser with every mailbox, each on its own. */
export async function registerDevice(
	subscription: Pick<PushSubscription, "toJSON">,
	mailboxIds: readonly string[],
	register: (mailboxId: string, device: DeviceKeys) => Promise<NotificationScope>,
): Promise<DeviceMailboxes> {
	const device = keysOf(subscription);
	if (!device) return { registered: [], off: [] };
	const results = await Promise.allSettled(mailboxIds.map((mailboxId) => register(mailboxId, device)));
	return {
		registered: mailboxIds.filter((_, index) => results[index].status === "fulfilled"),
		off: mailboxIds.filter((_, index) => { const result = results[index]; return result.status === "fulfilled" && result.value === "off"; }),
	};
}
