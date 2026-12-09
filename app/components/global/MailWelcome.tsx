import { Button } from "@cloudflare/kumo";
import { DeviceMobileIcon, BellIcon, XIcon } from "@phosphor-icons/react";
import { useEffect, useState } from "react";
import { useNavigate } from "react-router";

export function MailWelcome({ email }: { email: string }) {
	const [visible, setVisible] = useState(false);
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
				<Button variant="secondary" size="sm" icon={<DeviceMobileIcon size={16} />} onClick={() => navigate("/settings/notifications#install-mail")}>Install app</Button>
				<Button variant="secondary" size="sm" icon={<BellIcon size={16} />} onClick={() => { dismiss(); navigate("/settings/notifications"); }}>Set up notifications</Button>
			</div>
		</div>
	</section>;
}
