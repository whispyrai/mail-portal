import { useEffect, useSyncExternalStore } from "react";

type InstallPrompt = Event & { prompt(): Promise<void> };
let prompt: InstallPrompt | null = null;
const listeners = new Set<() => void>();
const update = (value: InstallPrompt | null) => {
	prompt = value;
	for (const notify of listeners) notify();
};

export function useCaptureInstallPrompt() {
	useEffect(() => {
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

export async function installMailApp() {
	if (prompt) await prompt.prompt();
	update(null);
}
