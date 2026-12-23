import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { accountApi } from "../../../shared/account-api";
import { decodeBase64Url } from "../../../shared/base64url";
import api from "~/services/api";
import { useMailboxes } from "~/queries/mailboxes";
import { useAppConfig, useCurrentActor } from "~/queries/push";
import { restoreExistingMailAlerts } from "../useForegroundMailAlerts";
import { registerDevice, type DeviceMailboxes } from "./device-registration";
import { waitForServiceWorkerReady } from "./service-worker-ready";

/** What this device covers; null when it takes no alerts. */
type Registration = DeviceMailboxes | null;

/**
 * This device's place on every mailbox the person owns or belongs to. A device that already takes alerts is registered
 * again on each app open and whenever a mailbox joins, so one shared with the person later is covered. It never asks
 * for permission and never changes a choice stored as off.
 */
export function useDeviceRegistration() {
	const { data: actor } = useCurrentActor();
	const { data: boxes } = useMailboxes();
	const mine = boxes?.filter((box) => box.mine !== false).map((box) => box.id).sort();
	const queryKey = ["push", "device", actor?.email ?? "", mine?.join() ?? ""];
	const query = useQuery({
		queryKey,
		enabled: Boolean(actor && mine?.length),
		staleTime: Number.POSITIVE_INFINITY,
		retry: false,
		placeholderData: keepPreviousData,
		queryFn: async (): Promise<Registration> => {
			if (!("PushManager" in window)) return null;
			const subscription = await (await waitForServiceWorkerReady())?.pushManager.getSubscription();
			if (!subscription || !restoreExistingMailAlerts(actor!.email)) return null;
			return registerDevice(subscription, mine!, async (mailboxId, keys) =>
				(await accountApi.notificationScope(mailboxId, (await api.registerPushSubscription(mailboxId, keys)).id)).scope);
		},
	});
	return { ...query, mine: mine ?? [], queryKey };
}

export type PushSubscriptionActionResult = "enabled" | "failed" | "denied";

// pushManager.subscribe() rejects with NotAllowedError when the device really
// refused. That rejection — not Notification.permission — is the only signal
// iOS reports reliably.
const isPermissionDenied = (error: unknown) => error instanceof Error && error.name === "NotAllowedError";

/** Turning alerts on: asks for permission (from the person's own tap), subscribes the browser and registers it with every mailbox. */
export function usePushSubscription() {
	const { data: config } = useAppConfig();
	const registration = useDeviceRegistration();
	const queryClient = useQueryClient();
	const vapidKey = config?.vapidPublicKey ?? null;
	const canSubscribe = typeof window !== "undefined" && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window
		&& !!vapidKey && registration.mine.length > 0;

	async function enable(): Promise<PushSubscriptionActionResult> {
		const applicationServerKey = vapidKey && decodeBase64Url(vapidKey);
		if (!canSubscribe || !applicationServerKey) return "failed";
		try {
			// Ask, but do not branch on the answer: iOS returns "denied" for web
			// apps it has never prompted for, so an early return here means the
			// prompt never gets a second chance. subscribe() below is the oracle.
			await Notification.requestPermission();
			const worker = await waitForServiceWorkerReady();
			if (!worker) return "failed";
			const subscription = await worker.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey });
			const covered = await registerDevice(subscription, registration.mine, async (mailboxId, keys) => {
				const device = await api.registerPushSubscription(mailboxId, keys);
				return (await accountApi.setNotificationScope(mailboxId, device.id, "all")).scope;
			});
			queryClient.setQueryData(registration.queryKey, covered);
			return "enabled";
		} catch (error) {
			if (isPermissionDenied(error)) return "denied";
			console.error("[pwa] push subscribe failed", error);
			return "failed";
		}
	}

	return {
		enable,
		/** The browser gave its subscription up. */
		disabled: () => queryClient.setQueryData(registration.queryKey, null),
		canSubscribe,
		hasVapidKey: !!vapidKey,
		registration,
	};
}
