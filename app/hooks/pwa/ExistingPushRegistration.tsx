import { lazy, Suspense, useEffect, useState } from "react";
import { waitForServiceWorkerReady } from "./service-worker-ready";

const RebindPushDevice = lazy(() => import("./RebindPushDevice"));

export function ExistingPushRegistration({ mailboxId, onAccessRevoked }: {
	mailboxId?: string;
	onAccessRevoked(mailboxId: string): void;
}) {
	const [subscription, setSubscription] = useState<PushSubscription | null>(null);
	useEffect(() => {
		if (!mailboxId || !("serviceWorker" in navigator) || !("PushManager" in window)) return;
		let cancelled = false;
		void waitForServiceWorkerReady().then((registration) => registration?.pushManager.getSubscription())
			.then((existing) => { if (!cancelled) setSubscription(existing ?? null); })
			.catch((error) => { if (!cancelled) console.error("[pwa] push rebind failed", error); });
		return () => { cancelled = true; };
	}, [mailboxId]);
	if (!mailboxId || !subscription) return null;
	return <Suspense><RebindPushDevice mailboxId={mailboxId} subscription={subscription} onAccessRevoked={onAccessRevoked} /></Suspense>;
}
