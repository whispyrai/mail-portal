import { Link, useNavigate } from "react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { WarningCircleIcon } from "@phosphor-icons/react";
import { useCallback } from "react";
import { useMailNotifications } from "~/hooks/useMailNotifications";
import { useMailFeed } from "~/queries/mail-feed";
import { exitRevokedMailbox, resolveMailboxChangeFeedStorage } from "~/queries/mailbox-change-feed";
import { ExistingPushRegistration } from "~/hooks/pwa/ExistingPushRegistration";
import { teamApi } from "../../../shared/team-api";

function AdminBanner() {
	const { data } = useQuery({ queryKey: ["team", "alerts", "open"], queryFn: () => teamApi.alerts() });
	const count = data?.alerts.length ?? 0;
	if (!count) return null;
	return (
		<Link to="/team/alerts" className="flex shrink-0 items-center gap-2 border-b border-kumo-line bg-kumo-recessed px-4 py-2 text-sm text-kumo-strong hover:underline md:px-6">
			<WarningCircleIcon size={17} aria-hidden="true" />
			{count} team {count === 1 ? "alert" : "alerts"}
		</Link>
	);
}

export default function ShellBackground({ backgroundMailbox, mailboxId, route, isAdmin }: {
	backgroundMailbox?: string;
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
	useMailFeed({
		onMailboxGone,
		onSessionLost: () => window.location.assign(`/login?${new URLSearchParams({ returnTo: route })}`),
	});
	useMailNotifications(backgroundMailbox);

	return <>
		<ExistingPushRegistration mailboxId={backgroundMailbox} onAccessRevoked={onMailboxGone} />
		{isAdmin && <AdminBanner />}
	</>;
}
