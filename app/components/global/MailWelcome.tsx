import { Button, Dialog } from "@cloudflare/kumo";
import { DeviceMobileIcon, BellIcon, XIcon } from "@phosphor-icons/react";
import { useEffect, useState } from "react";
import { useNavigate } from "react-router";
import { detectPwaInstallEnvironment } from "~/utils/pwa/detectPlatform";
import { InstallGuidance } from "~/components/settings/push-notifications/InstallGuidance";
import { installMailApp, useInstallPrompt } from "~/components/settings/push-notifications/install-prompt";

export function MailWelcome({ email }: { email: string }) {
	const [visible, setVisible] = useState(false);
	const [showInstall, setShowInstall] = useState(false);
	const prompt = useInstallPrompt();
	const navigate = useNavigate();
	const key = `mail-portal:welcome:${email}`;
	useEffect(() => { setVisible(!localStorage.getItem(key)); }, [key]);
	const dismiss = () => { localStorage.setItem(key, "seen"); setVisible(false); };
	if (!visible) return null;
	return <section aria-label="Welcome to Mail" className="shrink-0 border-b border-kumo-line bg-kumo-recessed px-3 py-2 md:px-6">
		<div className="flex flex-wrap items-center gap-x-3 gap-y-1">
			<h2 className="me-auto text-sm font-semibold">Welcome to Mail</h2>
			<Button variant="ghost" size="sm" shape="square" icon={<XIcon size={14} />} aria-label="Dismiss welcome" onClick={dismiss} />
			<div className="flex w-full flex-wrap gap-1 md:order-0 md:w-auto">
				<Button variant="secondary" size="sm" icon={<DeviceMobileIcon size={16} />} onClick={() => prompt ? void installMailApp() : setShowInstall(true)}>Install app</Button>
				<Button variant="secondary" size="sm" icon={<BellIcon size={16} />} onClick={() => { dismiss(); navigate("/settings/notifications"); }}>Turn on notifications</Button>
			</div>
		</div>
		<Dialog.Root open={showInstall} onOpenChange={setShowInstall}>
			<Dialog>
				<Dialog.Title>Install Mail</Dialog.Title>
				<div className="mt-4"><InstallGuidance forNotifications={false} environment={detectPwaInstallEnvironment()} installPromptAvailable={Boolean(prompt)} onInstall={() => void installMailApp()} /></div>
				<div className="mt-4 flex justify-end"><Button variant="secondary" onClick={() => setShowInstall(false)}>Done</Button></div>
			</Dialog>
		</Dialog.Root>
	</section>;
}
