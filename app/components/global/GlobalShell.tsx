import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { Outlet, useLocation, useNavigate, useParams } from "react-router";
import { useIsFetching } from "@tanstack/react-query";
import { PencilSimpleIcon } from "@phosphor-icons/react";
import { Button, useKumoToastManager } from "@cloudflare/kumo";
import { installMailApp, useCaptureInstallPrompt } from "~/components/settings/push-notifications/install-prompt";
import Header from "~/components/Header";
import Sidebar from "~/components/Sidebar";
import MailKeyboardController from "~/components/MailKeyboardController";
import { SkeletonRows } from "~/components/ui/SkeletonRows";
import { ToastSlot } from "~/components/ui/ToastSlot";
import { useUIStore } from "~/hooks/useUIStore";
import { useAccount, useCurrentActor } from "~/queries/shell";
import { setThemePreference } from "~/lib/theme";

const ShellBackground = lazy(() => import("./ShellBackground"));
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

/**
 * A member's first sign-in on a device offers to install Mail and turn on notifications, once, in the toast slot above
 * the bottom bar. It passes like any notice and never waits inside a composer; Settings › Notifications keeps the way in.
 */
function NewDeviceOffer({ email }: { email: string }) {
	const toasts = useKumoToastManager();
	const navigate = useNavigate();
	useEffect(() => {
		const key = `mail-portal:app-setup-seen:${email}`;
		// A device that already lets Mail notify has nothing to set up.
		if (localStorage.getItem(key) || useUIStore.getState().isComposing || ("Notification" in window && Notification.permission === "granted")) return;
		let unmounted = false;
		const answer = (setUp: boolean) => {
			toasts.close(id);
			if (!setUp) return;
			installMailApp();
			navigate("/settings/notifications");
		};
		const id: string = toasts.add({
			title: "Get new mail as it arrives",
			description: "Install Mail on this device and turn on notifications.",
			timeout: 15_000,
			// Answered or closed, it is not offered again on this device.
			onClose: () => unmounted || localStorage.setItem(key, "yes"),
			actions: [
				{ children: "Set up", size: "sm", variant: "primary", onClick: () => answer(true) },
				{ children: "Not now", size: "sm", variant: "ghost", onClick: () => answer(false) },
			],
		});
		// Writing starts: the offer steps aside rather than sit in the composer.
		const stopWatching = useUIStore.subscribe((state) => { if (state.isComposing) toasts.close(id); });
		return () => {
			unmounted = true;
			stopWatching();
			toasts.close(id);
		};
	}, [email]);
	return null;
}

export default function GlobalShell() {
	useCaptureInstallPrompt();
	const { pathname, search } = useLocation();
	const { mailboxId, conversationId, folder } = useParams();
	const { data: actor } = useCurrentActor();
	const settled = useFirstReadsSettled();
	const { data: account } = useAccount(settled);
	const open = useUIStore((store) => store.isSidebarOpen);
	const close = useUIStore((store) => store.closeSidebar);
	const composing = useUIStore((store) => store.isComposing);
	const startCompose = useUIStore((store) => store.startCompose);
	const phoneCompose = actor && !open && !composing && !conversationId &&
		(/^(?:\/inbox|\/later|\/search)(?:\/|$)/.test(pathname) || Boolean(folder));

	const route = pathname + search;
	const previousRoute = useRef(route);
	useEffect(() => {
		if (previousRoute.current !== route) close();
		previousRoute.current = route;
	}, [route, close]);
	useEffect(() => {
		if (account) setThemePreference(account.preferences.theme);
	}, [account]);

	return (
		<div data-mail-shell className="flex h-dvh min-w-0 overflow-hidden bg-kumo-base">
			<MailKeyboardController />
			{open && <button type="button" aria-label="Close mail menu" onClick={close} className="fixed inset-0 z-30 bg-kumo-contrast/30 md:hidden" />}
			<div id="mail-navigation" className={`${open ? "flex" : "hidden"} fixed inset-y-0 start-0 z-40 w-64 max-w-[85vw] flex-col border-e border-kumo-line bg-kumo-recessed md:static md:z-auto md:flex md:shrink-0`}>
				<Sidebar backgroundReady={settled} />
			</div>
			<div className="flex min-w-0 flex-1 flex-col">
				<Header />
				{/* Offered over the list, never over a message someone came to read. */}
				{actor?.role === "AGENT" && !conversationId && <NewDeviceOffer key={actor.email} email={actor.email} />}
				{settled && <Suspense><ShellBackground backgroundMailbox={mailboxId ?? actor?.mailbox} mailboxId={mailboxId} route={route} isAdmin={actor?.role === "ADMIN"} /></Suspense>}
				<main className="min-h-0 min-w-0 flex-1 overflow-hidden">
					<Outlet />
				</main>
				<ToastSlot rank={0} className="px-3 py-2 md:px-6 [&>*]:max-w-md" />
				{phoneCompose && <div data-mail-compose-entry className="flex shrink-0 justify-end border-t border-kumo-line bg-kumo-base px-3 pt-2 pb-safe md:hidden">
					<Button variant="primary" icon={<PencilSimpleIcon size={17} />} onClick={() => startCompose()}>Compose</Button>
				</div>}
			</div>
			{composing && <Suspense fallback={<div className="fixed inset-x-0 bottom-0 z-30 bg-kumo-base p-4 md:start-auto md:end-4 md:w-96"><SkeletonRows count={3} /></div>}><ComposeEmail mailboxId={mailboxId ?? actor?.mailbox} /></Suspense>}
		</div>
	);
}
