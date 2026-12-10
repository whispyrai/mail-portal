import { useKumoToastManager } from "@cloudflare/kumo";
import { useEffect } from "react";
import { useLocation, useNavigate } from "react-router";
import { useUIStore } from "~/hooks/useUIStore";
import { clearComposeRecovery, readStoredComposeRecovery, writeComposeRecovery } from "~/lib/compose-recovery";
import api from "~/services/api";
import { ApiError } from "~/services/api-request";

const STORAGE_KEY = "mail-portal.compose-recovery";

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
		let id: string | null = null;
		let gone = false;
		const withdraw = () => {
			gone = true;
			if (id) toastManager.close(id);
		};
		// Another tab sent, discarded or is still writing this message: the copy is not left over any more.
		const onStorage = (event: StorageEvent) => {
			if (event.key === STORAGE_KEY || event.key === null) withdraw();
		};
		window.addEventListener("storage", onStorage);
		const offer = () => {
			if (gone || useUIStore.getState().isComposing) return;
			id = toastManager.add({
				title: "Your unsent message is here",
				description: kept.subject.trim() || undefined,
				// It passes like any notice; the copy stays on this device and is offered again on the next visit.
				timeout: 10_000,
				actions: [
					{
						children: "Open it",
						variant: "primary" as const,
						size: "sm" as const,
						onClick: () => {
							withdraw();
							startCompose({ mode: "new", originalEmail: null });
							// Opening a composer clears the kept copy; put it back so the composer starts from it.
							writeComposeRecovery(kept);
							const home = `/mailbox/${encodeURIComponent(kept.mailboxId)}`;
							if (!pathname.startsWith(home)) navigate(`${home}/emails/inbox`);
						},
					},
				],
			});
		};
		// A copy the server already holds in full is in Drafts and in its conversation: there is nothing to offer.
		const { lifecycle } = kept;
		if (kept.identity && lifecycle.phase === "saved" && lifecycle.localRevision === lifecycle.savedRevision) {
			clearComposeRecovery();
			return () => window.removeEventListener("storage", onStorage);
		}
		// A copy whose saved draft is gone was sent or discarded elsewhere.
		if (!kept.identity) offer();
		else
			api.getEmail(kept.mailboxId, kept.identity.id).then(offer, (error) => {
				if (error instanceof ApiError && error.status === 404) clearComposeRecovery();
				else offer();
			});
		return () => window.removeEventListener("storage", onStorage);
	}, []);

	return null;
}
