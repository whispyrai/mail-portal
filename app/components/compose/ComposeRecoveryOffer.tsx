import { useKumoToastManager } from "@cloudflare/kumo";
import { useEffect } from "react";
import { useLocation, useNavigate } from "react-router";
import { useUIStore } from "~/hooks/useUIStore";
import { readStoredComposeRecovery, writeComposeRecovery } from "~/lib/compose-recovery";

/** A tab that was closed or crashed mid-message leaves its copy on this device; the next visit offers it back once. */
export default function ComposeRecoveryOffer() {
	const toastManager = useKumoToastManager();
	const navigate = useNavigate();
	const { pathname } = useLocation();
	const startCompose = useUIStore((state) => state.startCompose);

	// Offered once per page load, wherever it lands.
	useEffect(() => {
		const kept = readStoredComposeRecovery();
		if (!kept || useUIStore.getState().isComposing) return;
		const id = toastManager.add({
			title: "Your unsent message is here",
			description: kept.subject.trim() || undefined,
			timeout: 0,
			actions: [
				{
					children: "Open it",
					variant: "primary" as const,
					size: "sm" as const,
					onClick: () => {
						toastManager.close(id);
						startCompose({ mode: "new", originalEmail: null });
						// Opening a composer clears the kept copy; put it back so the composer starts from it.
						writeComposeRecovery(kept);
						const home = `/mailbox/${encodeURIComponent(kept.mailboxId)}`;
						if (!pathname.startsWith(home)) navigate(`${home}/emails/inbox`);
					},
				},
			],
		});
	}, []);

	return null;
}
