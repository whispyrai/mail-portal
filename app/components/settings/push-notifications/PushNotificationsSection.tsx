import { Button, Switch } from "@cloudflare/kumo";
import { useState } from "react";
import { useForegroundMailAlerts } from "~/hooks/useForegroundMailAlerts";
import { usePushSubscription } from "~/hooks/pwa/usePushSubscription";
import { waitForServiceWorkerReady } from "~/hooks/pwa/service-worker-ready";
import { installMailApp, useInstallPrompt } from "./install-prompt";
import { Section } from "../SettingsFields";

export function PushNotificationsSection({ mailboxId, email }: { mailboxId: string; email: string }) {
	const { enabled, setEnabled } = useForegroundMailAlerts(email);
	const { enable, canSubscribe } = usePushSubscription(mailboxId, email);
	const prompt = useInstallPrompt();
	const [busy, setBusy] = useState(false);
	const [hint, setHint] = useState("");

	async function change(next: boolean) {
		setBusy(true);
		setHint("");
		try {
			if (!next && "serviceWorker" in navigator && "PushManager" in window) {
				const registration = await waitForServiceWorkerReady();
				const subscription = await registration?.pushManager.getSubscription();
				if (subscription && !(await subscription.unsubscribe())) throw new Error();
			}
			setEnabled(next);
			if (next && canSubscribe && await enable() !== "enabled") {
				setHint("You'll get notifications while Mail is open. To get them when it's closed, allow notifications for Mail in your browser.");
			}
		} catch {
			setHint("Notifications couldn't be changed. Try again.");
		} finally {
			setBusy(false);
		}
	}

	return <>
		<Section heading="Notifications">
			<Switch label="Notify me about new mail from people" checked={enabled} disabled={busy} onCheckedChange={(next) => void change(next)} className={enabled ? undefined : "border-kumo-subtle bg-kumo-fill"} />
			{hint && <p role="status" className="text-sm text-kumo-subtle">{hint}</p>}
		</Section>
		{prompt && <Section heading="Mail App"><div><Button variant="secondary" onClick={() => void installMailApp()}>Install app</Button></div></Section>}
	</>;
}
