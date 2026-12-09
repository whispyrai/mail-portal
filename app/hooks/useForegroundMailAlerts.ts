import { useSyncExternalStore } from "react";

const event = "mail:foreground-alerts";
const key = (email: string) => `mail-portal:foreground-alerts:${email}`;
const subscribe = (changed: () => void) => {
	window.addEventListener(event, changed);
	window.addEventListener("storage", changed);
	return () => {
		window.removeEventListener(event, changed);
		window.removeEventListener("storage", changed);
	};
};

export function useForegroundMailAlerts(email: string | undefined) {
	const enabled = useSyncExternalStore(subscribe, () => Boolean(email && localStorage.getItem(key(email)) !== "off"), () => false);
	return {
		enabled,
		setEnabled(value: boolean) {
			if (!email) return;
			localStorage.setItem(key(email), value ? "on" : "off");
			window.dispatchEvent(new Event(event));
		},
	};
}
