import { useEffect, useSyncExternalStore } from "react";

type InstallPrompt = Event & { prompt(): Promise<void> };
declare global {
	/** Caught by the document head before the app starts, since the browser offers it only once. */
	interface Window { __mailInstallPrompt?: InstallPrompt | null }
}
let prompt: InstallPrompt | null = null;
const listeners = new Set<() => void>();
const update = (value: InstallPrompt | null) => {
	prompt = value;
	if (typeof window !== "undefined") window.__mailInstallPrompt = value;
	for (const notify of listeners) notify();
};

export function useCaptureInstallPrompt() {
	useEffect(() => {
		if (window.__mailInstallPrompt) update(window.__mailInstallPrompt);
		const onPrompt = (event: Event) => {
			if (!("prompt" in event) || typeof event.prompt !== "function") return;
			event.preventDefault();
			update(event as InstallPrompt);
		};
		const onInstalled = () => update(null);
		window.addEventListener("beforeinstallprompt", onPrompt);
		window.addEventListener("appinstalled", onInstalled);
		return () => {
			window.removeEventListener("beforeinstallprompt", onPrompt);
			window.removeEventListener("appinstalled", onInstalled);
		};
	}, []);
}

function subscribe(render: () => void) {
	listeners.add(render);
	return () => { listeners.delete(render); };
}

export function useInstallPrompt() {
	return useSyncExternalStore(subscribe, () => prompt, () => null);
}

export function installMailApp(): boolean {
	if (!prompt) return false;
	const current = prompt;
	update(null);
	void current.prompt().catch(() => undefined);
	return true;
}
