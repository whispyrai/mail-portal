import { lazy, Suspense, useEffect, useState } from "react";
import { PASSKEY_OFFER_KEY } from "../../shared/passkey";

const PasskeySetupDialog = lazy(() => import("./PasskeySetupDialog"));

export const PASSKEY_SETUP_OPEN_EVENT = "mail:passkey-setup-open";

/** True on a device with its own Face ID or fingerprint that the browser can use. */
export function usePasskeyDevice(): boolean {
	const [capable, setCapable] = useState(false);
	useEffect(() => {
		if (!window.PublicKeyCredential?.parseCreationOptionsFromJSON) return;
		void PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable().then(
			setCapable,
		);
	}, []);
	return capable;
}

export default function PasskeySetupOffer() {
	const [open, setOpen] = useState<boolean | null>(null);
	useEffect(() => {
		const show = () => setOpen(true);
		if (sessionStorage.getItem(PASSKEY_OFFER_KEY)) {
			sessionStorage.removeItem(PASSKEY_OFFER_KEY);
			show();
		}
		window.addEventListener(PASSKEY_SETUP_OPEN_EVENT, show);
		return () => window.removeEventListener(PASSKEY_SETUP_OPEN_EVENT, show);
	}, []);
	return open === null ? null : <Suspense><PasskeySetupDialog open={open} onOpenChange={setOpen} /></Suspense>;
}
