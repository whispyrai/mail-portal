import { useEffect, useRef } from "react";
import { useAppConfig, useCurrentActor, useRegisterPushDevice } from "~/queries/push";
import { ApiError } from "~/services/api-request";
import { restoreExistingMailAlerts } from "../useForegroundMailAlerts";
import { rebindPushSubscription } from "./push-rebind";

export default function RebindPushDevice({ mailboxId, subscription, onAccessRevoked }: {
	mailboxId: string;
	subscription: PushSubscription;
	onAccessRevoked(mailboxId: string): void;
}) {
	const { data: config } = useAppConfig();
	const { data: actor } = useCurrentActor();
	const register = useRegisterPushDevice(mailboxId, actor?.email);
	const registerRef = useRef(register.mutateAsync);
	registerRef.current = register.mutateAsync;
	const vapidKey = config?.vapidPublicKey;
	useEffect(() => {
		if (!actor?.email || !vapidKey || !restoreExistingMailAlerts(actor.email)) return;
		let cancelled = false;
		void rebindPushSubscription(subscription, (payload) => registerRef.current(payload))
			.catch((error) => {
				if (cancelled) return;
				if (error instanceof ApiError && error.status === 403) onAccessRevoked(mailboxId);
				else console.error("[pwa] push rebind failed", error);
			});
		return () => { cancelled = true; };
	}, [actor?.email, mailboxId, onAccessRevoked, subscription, vapidKey]);
	return null;
}
