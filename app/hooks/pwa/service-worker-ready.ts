const SW_READY_TIMEOUT_MS = 10_000;

// navigator.serviceWorker.ready never rejects, so race it against a timeout.
export async function waitForServiceWorkerReady(): Promise<ServiceWorkerRegistration | null> {
	if (!("serviceWorker" in navigator)) return null;
	return Promise.race([
		navigator.serviceWorker.ready,
		new Promise<null>((resolve) => setTimeout(() => resolve(null), SW_READY_TIMEOUT_MS)),
	]);
}
