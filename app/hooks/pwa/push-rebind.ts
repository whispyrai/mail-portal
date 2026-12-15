export type PushRegistrationPayload = {
	endpoint: string;
	keys: { p256dh: string; auth: string };
};

type ExistingPushSubscription = {
	toJSON(): {
		endpoint?: string;
		keys?: { p256dh?: string; auth?: string };
	};
};

/** Bind an existing browser capability without prompting or subscribing. */
export async function rebindPushSubscription(
	subscription: ExistingPushSubscription | null,
	register: (payload: PushRegistrationPayload) => Promise<unknown>,
): Promise<"rebound" | "skipped"> {
	if (!subscription) return "skipped";
	const json = subscription.toJSON();
	const endpoint = json.endpoint ?? "";
	const p256dh = json.keys?.p256dh ?? "";
	const auth = json.keys?.auth ?? "";
	if (!endpoint || !p256dh || !auth) return "skipped";
	await register({ endpoint, keys: { p256dh, auth } });
	return "rebound";
}
