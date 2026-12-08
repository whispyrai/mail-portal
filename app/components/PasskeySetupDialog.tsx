import { Button, Dialog, useKumoToastManager } from "@cloudflare/kumo";
import { useQueryClient } from "@tanstack/react-query";
import { accountKey } from "~/queries/shell";
import { useEffect, useState } from "react";
import api from "~/services/api";
import { PASSKEY_OFFER_KEY } from "../../shared/passkey";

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

/**
 * Turns on Face ID or fingerprint sign-in for this device. Opens by itself once
 * after a password sign-in, and from the account menus after that.
 */
export default function PasskeySetupDialog() {
	const [open, setOpen] = useState(false);
	const [waiting, setWaiting] = useState(false);
	const [failed, setFailed] = useState(false);
	const toast = useKumoToastManager();
	const cache = useQueryClient();

	useEffect(() => {
		const show = () => {
			setFailed(false);
			setOpen(true);
		};
		if (sessionStorage.getItem(PASSKEY_OFFER_KEY)) {
			sessionStorage.removeItem(PASSKEY_OFFER_KEY);
			show();
		}
		window.addEventListener(PASSKEY_SETUP_OPEN_EVENT, show);
		return () => window.removeEventListener(PASSKEY_SETUP_OPEN_EVENT, show);
	}, []);

	const turnedOn = () => {
		setOpen(false);
		void cache.invalidateQueries({ queryKey: accountKey });
		toast.add({ title: "Face ID or fingerprint sign-in is on for this device" });
	};

	const turnOn = async () => {
		setFailed(false);
		setWaiting(true);
		try {
			const { options, txn } = await api.startPasskeySetup();
			const credential = await navigator.credentials.create({
				publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(options),
			});
			await api.savePasskey(txn, credential);
			turnedOn();
		} catch (error) {
			const reason = error instanceof DOMException ? error.name : "";
			// InvalidStateError: this device is already set up for this person.
			if (reason === "InvalidStateError") turnedOn();
			// NotAllowedError: the person dismissed their device's prompt.
			else if (reason !== "NotAllowedError") setFailed(true);
		} finally {
			setWaiting(false);
		}
	};

	return (
		<Dialog.Root open={open} onOpenChange={setOpen}>
			<Dialog size="sm" className="w-[calc(100vw-1rem)] p-5 sm:w-auto sm:p-6">
				<Dialog.Title className="text-base font-semibold text-kumo-default">
					Sign in faster next time
				</Dialog.Title>
				<Dialog.Description className="mt-2 text-sm text-kumo-subtle">
					Use Face ID or your fingerprint on this device instead of typing your
					password.
				</Dialog.Description>
				{failed && (
					<p role="alert" className="mt-3 text-sm text-kumo-danger">
						We could not turn it on for this device. You can keep signing in with
						your password.
					</p>
				)}
				<div className="mt-5 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
					<Dialog.Close
						render={(props) => (
							<Button {...props} variant="secondary" className="w-full justify-center sm:w-auto">
								Not now
							</Button>
						)}
					/>
					<Button
						variant="primary"
						className="w-full justify-center sm:w-auto"
						onClick={turnOn}
						disabled={waiting}
					>
						{waiting ? "Waiting for your device…" : "Turn it on"}
					</Button>
				</div>
			</Dialog>
		</Dialog.Root>
	);
}
