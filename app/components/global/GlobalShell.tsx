import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { Link, Outlet, useLocation, useNavigate, useParams } from "react-router";
import { useIsFetching, useQuery, useQueryClient } from "@tanstack/react-query";
import { PencilSimpleIcon, WarningCircleIcon } from "@phosphor-icons/react";
import { Button } from "@cloudflare/kumo";
import { MailWelcome } from "./MailWelcome";
import { useCaptureInstallPrompt } from "~/components/settings/push-notifications/install-prompt";
import Header from "~/components/Header";
import Sidebar from "~/components/Sidebar";
import MailKeyboardController from "~/components/MailKeyboardController";
import { SkeletonRows } from "~/components/ui/SkeletonRows";
import { useMailNotifications } from "~/hooks/useMailNotifications";
import { useUIStore } from "~/hooks/useUIStore";
import { useAccount, useCurrentActor } from "~/queries/shell";
import { useMailFeed } from "~/queries/mail-feed";
import { exitRevokedMailbox, resolveMailboxChangeFeedStorage } from "~/queries/mailbox-change-feed";
import { ExistingPushRegistration } from "~/hooks/pwa/ExistingPushRegistration";
import { setThemePreference } from "~/lib/theme";
import { teamApi } from "../../../shared/team-api";

const ComposeEmail = lazy(() => import("~/components/ComposeEmail"));

/** How long after the page's first reads land the shell starts its own background reads. */
const SECONDARY_READS_AFTER_MS = 1_000;

/**
 * True a beat after the page's first reads are in and on screen. The shell's background reads (account
 * preferences, team alerts, push, new-mail toasts, the change feed) wait for it, so the list never queues
 * behind them (law 8.2).
 */
function useFirstReadsSettled() {
	const fetching = useIsFetching();
	const [settled, setSettled] = useState(false);
	useEffect(() => {
		const timer = window.setTimeout(() => setSettled(true), 4_000);
		return () => window.clearTimeout(timer);
	}, []);
	useEffect(() => {
		if (settled || fetching > 0) return;
		const timer = window.setTimeout(() => setSettled(true), SECONDARY_READS_AFTER_MS);
		return () => window.clearTimeout(timer);
	}, [fetching, settled]);
	return settled;
}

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
	useCaptureInstallPrompt();
	const { pathname, search } = useLocation();
	const { mailboxId, conversationId, folder } = useParams();
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const { data: actor } = useCurrentActor();
	const settled = useFirstReadsSettled();
	const { data: account } = useAccount(settled);
	const open = useUIStore((store) => store.isSidebarOpen);
	const close = useUIStore((store) => store.closeSidebar);
	const composing = useUIStore((store) => store.isComposing);
	const startCompose = useUIStore((store) => store.startCompose);
	const isMailList = !conversationId && (/^\/(inbox|follow-up|later|search)$/.test(pathname) || Boolean(folder));
	const phoneCompose = isMailList && actor && !composing;

	const route = pathname + search;
	const previousRoute = useRef(route);
	useEffect(() => {
		if (previousRoute.current !== route) close();
		previousRoute.current = route;
	}, [route, close]);
	useEffect(() => {
		if (account) setThemePreference(account.preferences.theme);
	}, [account]);

	const onMailboxGone = useCallback((id: string) => {
		exitRevokedMailbox({
			queryClient, mailboxId: id,
			storage: resolveMailboxChangeFeedStorage(() => localStorage),
			onExit: id === mailboxId ? () => navigate("/inbox", { replace: true }) : undefined,
		});
	}, [mailboxId, navigate, queryClient]);
	useMailFeed({
		onMailboxGone,
		onSessionLost: () => window.location.assign(`/login?${new URLSearchParams({ returnTo: pathname + search })}`),
	}, settled);
	const backgroundMailbox = settled ? mailboxId ?? actor?.mailbox : undefined;
	useMailNotifications(backgroundMailbox);

	return (
		<div className="flex h-dvh min-w-0 overflow-hidden bg-kumo-base">
			<MailKeyboardController />
			<ExistingPushRegistration mailboxId={backgroundMailbox} onAccessRevoked={onMailboxGone} />
			{open && <button type="button" aria-label="Close mail menu" onClick={close} className="fixed inset-0 z-30 bg-kumo-contrast/30 md:hidden" />}
			<div id="mail-navigation" className={`${open ? "flex" : "hidden"} fixed inset-y-0 start-0 z-40 w-64 max-w-[85vw] flex-col border-e border-kumo-line bg-kumo-recessed md:static md:z-auto md:flex md:shrink-0`}>
				<Sidebar backgroundReady={settled} />
			</div>
			<div className="flex min-w-0 flex-1 flex-col">
				<Header />
				{actor && isMailList && <MailWelcome key={actor.email} email={actor.email} />}
				{settled && actor?.role === "ADMIN" && <AdminBanner />}
				<main className="min-h-0 min-w-0 flex-1 overflow-hidden">
					<Outlet />
				</main>
				{phoneCompose && <div data-mail-compose-entry className="flex shrink-0 justify-end border-t border-kumo-line bg-kumo-base px-3 pt-2 pb-safe md:hidden">
					<Button variant="primary" icon={<PencilSimpleIcon size={17} />} onClick={() => startCompose()}>Compose</Button>
				</div>}
			</div>
			{composing && <Suspense fallback={<div className="fixed inset-x-0 bottom-0 z-30 bg-kumo-base p-4 md:start-auto md:end-4 md:w-96"><SkeletonRows count={3} /></div>}><ComposeEmail mailboxId={mailboxId ?? actor?.mailbox} /></Suspense>}
		</div>
	);
}
