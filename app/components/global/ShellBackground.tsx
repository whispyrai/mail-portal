import { Link, useNavigate } from "react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { WarningCircleIcon } from "@phosphor-icons/react";
import { useCallback, useRef } from "react";
import { useKumoToastManager } from "@cloudflare/kumo";
import { useDeviceRegistration } from "~/hooks/pwa/useDeviceRegistration";
import { useForegroundMailAlerts } from "~/hooks/useForegroundMailAlerts";
import { newMailToast } from "~/lib/new-mail-toasts";
import { useMailFeed } from "~/queries/mail-feed";
import { exitRevokedMailbox, resolveMailboxChangeFeedStorage } from "~/queries/mailbox-change-feed";
import { useCurrentActor } from "~/queries/shell";
import { teamApi } from "../../../shared/team-api";

function AdminBanner() {
	const { data } = useQuery({ queryKey: ["team", "alerts", "open"], queryFn: () => teamApi.alerts() });
	const count = data?.alerts.length ?? 0;
	if (!count) return null;
	return (
		<Link to="/team/health" className="flex shrink-0 items-center gap-2 border-b border-kumo-line bg-kumo-recessed px-4 py-2 text-sm text-kumo-strong hover:underline md:px-6">
			<WarningCircleIcon size={17} aria-hidden="true" />
			{count} team {count === 1 ? "alert" : "alerts"}
		</Link>
	);
}

export default function ShellBackground({ mailboxId, route, isAdmin }: {
	mailboxId?: string;
	route: string;
	isAdmin: boolean;
}) {
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const onMailboxGone = useCallback((id: string) => {
		exitRevokedMailbox({
			queryClient, mailboxId: id,
			storage: resolveMailboxChangeFeedStorage(() => localStorage),
			onExit: id === mailboxId ? () => navigate("/inbox", { replace: true }) : undefined,
		});
	}, [mailboxId, navigate, queryClient]);
	const { data: actor } = useCurrentActor();
	const { enabled: alerts } = useForegroundMailAlerts(actor?.email);
	const device = useDeviceRegistration();
	const toasts = useKumoToastManager();
	const told = useRef(new Set<string>());
	useMailFeed({
		onMailboxGone,
		// Until this device's registration is known, a browser notification may be on its way: no toast doubles it.
		onArrivals: (arrived) => {
			if (!alerts || device.isPending) return;
			const toast = newMailToast(arrived, (id) => Boolean(device.data?.registered.includes(id)), told.current);
			if (toast) toasts.add(toast);
		},
		onSessionLost: () => window.location.assign(`/login?${new URLSearchParams({ returnTo: route })}`),
	});

	return isAdmin && <AdminBanner />;
}
