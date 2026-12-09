import { Button, Switch } from "@cloudflare/kumo";
import { useEffect, useState } from "react";
import { useForegroundMailAlerts } from "~/hooks/useForegroundMailAlerts";
import { usePushSubscription } from "~/hooks/pwa/usePushSubscription";
import { waitForServiceWorkerReady } from "~/hooks/pwa/service-worker-ready";
import { detectPwaInstallEnvironment } from "~/utils/pwa/detectPlatform";
import { InstallGuidance } from "./InstallGuidance";
import { installMailApp, useInstallPrompt } from "./install-prompt";
import { Section } from "../SettingsFields";

type Readiness = "checking" | "ready" | "foreground" | "blocked";

const status: Record<Readiness, string> = {
	checking: "Checking notification permission on this device…",
	ready: "This device can notify you even when Mail is closed.",
	foreground: "You’ll see alerts while Mail is open on this device.",
	blocked: "Browser notifications are blocked. Allow them in your browser’s site settings, then try again.",
};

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
			return "Notification" in window && Notification.permission === "denied" ? "blocked" : "foreground";
		}
		void check().then((result) => { if (current) setReadiness(result); }, () => {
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
			setReadiness(result === "enabled" ? "ready" : result === "denied" ? "blocked" : "foreground");
			setEnabled(true);
		} catch {
			setHint("Notifications couldn't be changed. Try again.");
		} finally {
			setBusy(false);
		}
	}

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

	const environment = detectPwaInstallEnvironment();
	return <>
		<Section heading="Notifications">
			<Switch label="Notify me about new mail from people" checked={enabled} disabled={busy} onCheckedChange={(next) => void change(next)} className={enabled ? undefined : "border-kumo-subtle bg-kumo-fill"} />
			<p role="status" className="text-sm text-kumo-subtle">{busy ? status.checking : enabled ? status[readiness] : "Notifications are off on this device."}</p>
			{enabled && readiness === "blocked" && <div><Button variant="secondary" disabled={busy} onClick={() => void change(true)}>Try again</Button></div>}
			{enabled && readiness === "foreground" && canSubscribe && <div><Button variant="secondary" disabled={busy} onClick={() => void change(true)}>Enable browser notifications</Button></div>}
			{enabled && readiness === "ready" && <div><Button variant="secondary" disabled={busy} onClick={() => void test()}>Send test notification</Button></div>}
			{hint && <p role="status" className="text-sm text-kumo-subtle">{hint}</p>}
		</Section>
		<Section heading="Mail App">
			{installed ? <p className="text-sm text-kumo-subtle">Mail is installed on this device.</p> :
				<InstallGuidance environment={environment} installPromptAvailable={Boolean(prompt)} onInstall={() => void installMailApp()} forNotifications={false} />}
			{enabled && !installed && environment.platform === "ios" && hasVapidKey && <p className="text-sm text-kumo-subtle">Open Mail from your Home Screen to allow browser notifications.</p>}
		</Section>
	</>;
}
