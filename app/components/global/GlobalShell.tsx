import { lazy, Suspense, useEffect } from "react";
import { Link, Outlet, useLocation, useNavigate, useParams } from "react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { WarningCircleIcon } from "@phosphor-icons/react";
import Header from "~/components/Header";
import Sidebar from "~/components/Sidebar";
import MailKeyboardController from "~/components/MailKeyboardController";
import { SkeletonRows } from "~/components/ui/SkeletonRows";
import { useMailNotifications } from "~/hooks/useMailNotifications";
import { useUIStore } from "~/hooks/useUIStore";
import { useAccount, useCurrentActor } from "~/queries/shell";
import { useMailFeed } from "~/queries/mail-feed";
import { exitRevokedMailbox, resolveMailboxChangeFeedStorage } from "~/queries/mailbox-change-feed";
import { useRebindExistingPushSubscription } from "~/hooks/pwa/usePushSubscription";
import { setThemePreference } from "~/lib/theme";
import { teamApi } from "../../../shared/team-api";

const ComposeEmail = lazy(() => import("~/components/ComposeEmail"));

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

export default function GlobalShell() {
	const { pathname, search } = useLocation();
	const { mailboxId } = useParams();
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const { data: actor } = useCurrentActor();
	const { data: account } = useAccount();
	const open = useUIStore((store) => store.isSidebarOpen);
	const close = useUIStore((store) => store.closeSidebar);
	const composing = useUIStore((store) => store.isComposing);

	useEffect(() => { close(); }, [pathname, search, close]);
	useEffect(() => {
		if (account) setThemePreference(account.preferences.theme);
	}, [account]);

	const onMailboxGone = (id: string) => {
		exitRevokedMailbox({
			queryClient, mailboxId: id,
			storage: resolveMailboxChangeFeedStorage(() => localStorage),
			onExit: id === mailboxId ? () => navigate("/inbox", { replace: true }) : undefined,
		});
	};
	useMailFeed({
		onMailboxGone,
		onSessionLost: () => window.location.assign(`/login?${new URLSearchParams({ returnTo: pathname + search })}`),
	});
	useRebindExistingPushSubscription(mailboxId ?? actor?.mailbox, onMailboxGone);
	useMailNotifications(mailboxId ?? actor?.mailbox);

	return (
		<div className="flex h-dvh min-w-0 overflow-hidden bg-kumo-base">
			<MailKeyboardController />
			{open && <button type="button" aria-label="Close mail menu" onClick={close} className="fixed inset-0 z-30 bg-kumo-contrast/30 md:hidden" />}
			<div id="mail-navigation" className={`${open ? "flex" : "hidden"} fixed inset-y-0 start-0 z-40 w-64 max-w-[85vw] flex-col border-e border-kumo-line bg-kumo-recessed md:static md:z-auto md:flex md:shrink-0`}>
				<Sidebar />
			</div>
			<div className="flex min-w-0 flex-1 flex-col">
				<Header />
				{actor?.role === "ADMIN" && <AdminBanner />}
				<main className="min-h-0 min-w-0 flex-1 overflow-hidden">
					<Outlet />
				</main>
			</div>
			{composing && <Suspense fallback={<div className="fixed inset-x-0 bottom-0 z-30 bg-kumo-base p-4 md:start-auto md:end-4 md:w-96"><SkeletonRows count={3} /></div>}><ComposeEmail mailboxId={mailboxId ?? actor?.mailbox} /></Suspense>}
		</div>
	);
}
