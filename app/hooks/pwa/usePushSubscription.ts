// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import { useState } from "react";
import { accountApi } from "../../../shared/account-api";
import { decodeBase64Url } from "../../../shared/base64url";
import {
	useAppConfig,
	useRegisterPushDevice,
} from "~/queries/push";
import { ApiError } from "~/services/api-request";

import { waitForServiceWorkerReady } from "./service-worker-ready";

/**
 * Subscribe this device to Web Push for `mailboxId` (WISER-240). `enable()`
 * requests permission (must be called from a user gesture), waits for the SW,
 * subscribes with the env's VAPID key, and stores the subscription.
 */
export type PushSubscriptionActionResult =
	| "enabled"
	| "failed"
	| "denied"
	| "revoked";

// pushManager.subscribe() rejects with NotAllowedError when the device really
// refused. That rejection — not Notification.permission — is the only signal
// iOS reports reliably.
function isPermissionDenied(error: unknown): boolean {
	return error instanceof Error && error.name === "NotAllowedError";
}

export function usePushSubscription(
	mailboxId: string | undefined,
	actorScope: string | undefined,
	onAccessRevoked?: (mailboxId: string) => void,
) {
	const { data: config } = useAppConfig();
	const register = useRegisterPushDevice(mailboxId, actorScope);
	const [isSubscribing, setIsSubscribing] = useState(false);

	const pushSupported =
		typeof window !== "undefined" &&
		"serviceWorker" in navigator &&
		"PushManager" in window &&
		"Notification" in window;

	const vapidKey = config?.vapidPublicKey ?? null;
	const canSubscribe = pushSupported && !!vapidKey && !!mailboxId;

	async function enable(): Promise<PushSubscriptionActionResult> {
		if (!canSubscribe || !vapidKey) return "failed";
		const applicationServerKey = decodeBase64Url(vapidKey);
		if (!applicationServerKey) return "failed";
		setIsSubscribing(true);
		try {
			// Ask, but do not branch on the answer: iOS returns "denied" for web
			// apps it has never prompted for, so an early return here means the
			// prompt never gets a second chance. subscribe() below is the oracle.
			await Notification.requestPermission();

			const registration = await waitForServiceWorkerReady();
			if (!registration) return "failed";

			let subscription: PushSubscription;
			try {
				subscription = await registration.pushManager.subscribe({
					userVisibleOnly: true,
					applicationServerKey,
				});
			} catch (err) {
				// Scoped to subscribe(): it is the only step that can legitimately
				// report a refusal, and classifying the whole block would mislabel a
				// later network failure as one, sending the user off to reinstall.
				if (isPermissionDenied(err)) return "denied";
				throw err;
			}
			const json = subscription.toJSON();
			const device = await register.mutateAsync({
				endpoint: json.endpoint ?? "",
				keys: { p256dh: json.keys?.p256dh ?? "", auth: json.keys?.auth ?? "" },
			});
			await accountApi.setNotificationScope(mailboxId!, device.id, "needs_reply");
			return "enabled";
		} catch (err) {
			if (err instanceof ApiError && err.status === 403 && mailboxId) {
				onAccessRevoked?.(mailboxId);
				return "revoked";
			}
			console.error("[pwa] push subscribe failed", err);
			return "failed";
		} finally {
			setIsSubscribing(false);
		}
	}

	return {
		enable,
		canSubscribe,
		isSubscribing,
		pushSupported,
		hasVapidKey: !!vapidKey,
	};
}
