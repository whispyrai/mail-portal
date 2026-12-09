import { useKumoToastManager } from "@cloudflare/kumo";
import { useLayoutEffect } from "react";

/** Space around a toast: its gap above the app's bottom edge and below it to the glass. */
const EDGE = 16;
/** A toast not measured yet is one line with an action. */
const LINE = 44;

/**
 * Toasts have a strip of their own at the bottom of the window. While one shows, `--toast-room` holds that strip's
 * height and the app (and any open dialog or sheet) ends above it, so a toast never covers anything (index.css).
 */
export function ToastRoom() {
	const { toasts } = useKumoToastManager();
	const front = toasts.find((toast) => toast.transitionStatus !== "ending" && !toast.limited);
	const room = front ? (front.height || LINE) + EDGE : 0;
	useLayoutEffect(() => {
		document.documentElement.style.setProperty("--toast-room", `${room}px`);
	}, [room]);
	return null;
}
