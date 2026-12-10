import { Button, Switch } from "@cloudflare/kumo";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useForegroundMailAlerts } from "~/hooks/useForegroundMailAlerts";
import { usePushSubscription } from "~/hooks/pwa/usePushSubscription";
import { waitForServiceWorkerReady } from "~/hooks/pwa/service-worker-ready";
import { detectPwaInstallEnvironment } from "~/utils/pwa/detectPlatform";
import { InstallGuidance } from "./InstallGuidance";
import { installMailApp, useInstallPrompt } from "./install-prompt";
import { Section } from "../SettingsFields";

type Readiness = "checking" | "ready" | "foreground";

const status: Record<Readiness, string> = {
	checking: "Checking notification permission on this device…",
	ready: "This device can notify you even when Mail is closed.",
	foreground: "You’ll see alerts while Mail is open on this device.",
};

/** How to lift a browser's block, in the words of the place the setting lives in the browser in hand. */
const unblock = (platform: string, browser: string) => {
	const where = platform === "ios"
		? "Your iPhone is blocking notifications from Mail. Open Settings › Notifications › Mail and turn on Allow Notifications."
		: platform === "android"
		? browser === "samsung"
			? "Samsung Internet is blocking notifications from Mail. Tap the icon at the left of the address bar › Permissions and allow Notifications."
			: "Chrome is blocking notifications from Mail. Tap the icon at the left of the address bar › Permissions › Notifications and choose Allow."
		: browser === "chrome"
		? "Chrome is blocking notifications from Mail. Click the icon at the left of the address bar and turn Notifications on."
		: browser === "edge"
		? "Edge is blocking notifications from Mail. Click the icon at the left of the address bar › Permissions for this site › Notifications and choose Allow."
		: browser === "firefox"
		? "Firefox is blocking notifications from Mail. Click the icon at the left of the address bar and remove Blocked next to Send Notifications."
		: browser === "safari"
		? "Safari is blocking notifications from Mail. Choose Safari › Settings › Websites › Notifications and set this site to Allow."
		: "Your browser is blocking notifications from Mail. Click the icon at the left of the address bar and allow Notifications.";
	return `${where} Then come back and ${platform === "desktop" ? "click" : "tap"} Try again.`;
};

const denied = () => "Notification" in window && Notification.permission === "denied";

const unchanging = () => () => {};

const standalone = () => window.matchMedia("(display-mode: standalone)").matches ||
	"standalone" in navigator && navigator.standalone === true;

export function PushNotificationsSection({ mailboxId, email }: { mailboxId: string; email: string }) {
	const { enabled, setEnabled } = useForegroundMailAlerts(email);
	const { enable, canSubscribe, hasVapidKey } = usePushSubscription(mailboxId, email);
	const prompt = useInstallPrompt();
	const [busy, setBusy] = useState(false);
	const [hint, setHint] = useState("");
	const [readiness, setReadiness] = useState<Readiness>("checking");
	const [installed, setInstalled] = useState(false);
	// The switch shows what the browser really allows: while it blocks Mail, the switch is off and says how to allow it.
	const [blocked, setBlocked] = useState(false);
	// Asked for and refused: once the browser allows Mail, the request finishes without a second press.
	const asked = useRef(false);
	const finish = useRef(() => {});
	useEffect(() => {
		const read = () => {
			const now = denied();
			setBlocked(now);
			if (now || !asked.current) return;
			asked.current = false;
			finish.current();
		};
		read();
		window.addEventListener("focus", read);
		let permission: PermissionStatus | undefined;
		void navigator.permissions?.query({ name: "notifications" }).then((status) => {
			permission = status;
			status.addEventListener("change", read);
		}, () => undefined);
		return () => {
			window.removeEventListener("focus", read);
			permission?.removeEventListener("change", read);
		};
	}, []);

	useEffect(() => {
		const update = () => setInstalled(standalone());
		update();
		window.addEventListener("appinstalled", update);
		return () => window.removeEventListener("appinstalled", update);
	}, []);

	useEffect(() => {
		if (!enabled || busy) return;
		let current = true;
		async function check() {
			if (canSubscribe) {
				const registration = await waitForServiceWorkerReady();
				if (await registration?.pushManager.getSubscription()) return "ready";
			}
			return "foreground";
		}
		void check().then((result: Readiness) => { if (current) setReadiness(result); }, () => {
			if (current) setReadiness("foreground");
		});
		return () => { current = false; };
	}, [enabled, busy, canSubscribe]);

	async function change(next: boolean) {
		setBusy(true);
		setHint("");
		try {
			if (!next) {
				if ("serviceWorker" in navigator && "PushManager" in window) {
					const registration = await waitForServiceWorkerReady();
					const subscription = await registration?.pushManager.getSubscription();
					if (subscription && !(await subscription.unsubscribe())) throw new Error();
				}
				setEnabled(false);
				return;
			}
			const result = canSubscribe ? await enable() : (
				"Notification" in window && await Notification.requestPermission() === "denied" ? "denied" : "failed"
			);
			if (result === "denied" || denied()) {
				setBlocked(true);
				asked.current = true;
				return;
			}
			setBlocked(false);
			setReadiness(result === "enabled" ? "ready" : "foreground");
			setEnabled(true);
		} catch {
			setHint("Notifications couldn't be changed. Try again.");
		} finally {
			setBusy(false);
		}
	}

	finish.current = () => void change(true);

	async function test() {
		try {
			const registration = await waitForServiceWorkerReady();
			if (!registration) throw new Error();
			await registration.showNotification("Mail notifications are working");
			setHint("Test notification sent.");
		} catch {
			setHint("The test notification couldn't be shown.");
		}
	}

	// The browser in hand is known only in the browser; the server's page leaves the line empty rather than guess.
	const platform = useSyncExternalStore(unchanging, () => detectPwaInstallEnvironment().platform, () => null);
	const browser = useSyncExternalStore(unchanging, () => detectPwaInstallEnvironment().browser, () => null);
	const on = enabled && !blocked;
	return <>
		<Section heading="Notifications">
			<Switch label="Notify me about new mail from people" checked={on} disabled={busy} onCheckedChange={(next) => void change(next)} className={on ? undefined : "border-kumo-subtle bg-kumo-fill"} />
			<p role="status" className={`text-sm ${blocked ? "text-kumo-warning" : "text-kumo-subtle"}`}>{busy ? status.checking : blocked ? unblock(platform ?? "unknown", browser ?? "other") : on ? status[readiness] : "Notifications are off on this device."}</p>
			{/* Allowed in the browser's settings, the person comes back here and tries again. */}
			{blocked && !busy && <div><Button variant="secondary" onClick={() => void change(true)}>Try again</Button></div>}
			{on && readiness === "foreground" && canSubscribe && <div><Button variant="secondary" disabled={busy} onClick={() => void change(true)}>Enable browser notifications</Button></div>}
			{on && readiness === "ready" && <div><Button variant="secondary" disabled={busy} onClick={() => void test()}>Send test notification</Button></div>}
			{hint && <p role="status" className="text-sm text-kumo-subtle">{hint}</p>}
		</Section>
		<Section heading="Mail App">
			{installed ? <p className="text-sm text-kumo-subtle">Mail is installed on this device.</p> :
				<InstallGuidance environment={platform && browser ? { platform, browser } : null} installPromptAvailable={Boolean(prompt)} onInstall={() => void installMailApp()} />}
			{enabled && !installed && platform === "ios" && hasVapidKey && <p className="text-sm text-kumo-subtle">Open Mail from your Home Screen to allow browser notifications.</p>}
		</Section>
	</>;
}
