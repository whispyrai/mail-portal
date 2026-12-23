import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { Link, Navigate, Outlet, useLocation, useNavigate, useParams } from "react-router";
import { useIsFetching } from "@tanstack/react-query";
import { EnvelopeSimpleIcon, PencilSimpleIcon } from "@phosphor-icons/react";
import { Button, buttonVariants, useKumoToastManager } from "@cloudflare/kumo";
import { Dialog } from "@cloudflare/kumo/primitives/dialog";
import { installMailApp, useCaptureInstallPrompt } from "~/components/settings/push-notifications/install-prompt";
import Header from "~/components/Header";
import Sidebar from "~/components/Sidebar";
import MailKeyboardController from "~/components/MailKeyboardController";
import { EmptyState } from "~/components/ui/EmptyState";
import { useMedia } from "~/components/ui/Sheet";
import { SkeletonRows } from "~/components/ui/SkeletonRows";
import { ToastSlot } from "~/components/ui/ToastSlot";
import { useUIStore } from "~/hooks/useUIStore";
import { useMailboxes } from "~/queries/mailboxes";
import { useAccount, useCurrentActor } from "~/queries/shell";
import { setThemePreference } from "~/lib/theme";
import { canonicalPath, listOfPath, pathOf, scopeOf, viewOf } from "~/lib/mail-path";
import { COMPOSE_FRAME, COMPOSE_WINDOW } from "~/lib/compose-surface";

/**
 * A link that names a mailbox the person has no mailbox called (a typo, one removed, or one they cannot open): said in
 * those words, with the same view over all their mailboxes one tap away.
 */
function NoSuchMailbox({ mailbox, pathname, search }: { mailbox: string; pathname: string; search: string }) {
	const view = viewOf(pathname, search);
	const elsewhere = !view || view.view === "team" || view.view === "quizzes" ? "/inbox"
		: view.view === "settings" ? pathOf({ ...view, mailbox: null })
		: pathOf({ ...view, mailbox: null, open: null });
	return <EmptyState role="alert" icon={<EnvelopeSimpleIcon size={20} />} title="No Such Mailbox"
		description={`You have no mailbox called ${mailbox}. It may have been removed, or the link may have a typo.`}
		action={<Link to={elsewhere} className={buttonVariants({ variant: "secondary" })}>{view?.view === "settings" ? "Open your settings" : "Show all your mailboxes"}</Link>} />;
}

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
	const { mailboxId, conversationId } = useParams();
	const { data: actor } = useCurrentActor();
	const settled = useFirstReadsSettled();
	const { data: account } = useAccount(settled);
	const open = useUIStore((store) => store.isSidebarOpen);
	const narrow = useMedia("(width < 48rem)");
	const close = useUIStore((store) => store.closeSidebar);
	const composing = useUIStore((store) => store.isComposing);
	const startCompose = useUIStore((store) => store.startCompose);
	const listView = !conversationId && (Boolean(listOfPath(pathname)) || pathname.startsWith("/search"));
	const phoneCompose = actor && !open && !composing && listView;
	// New mail is written from the mailbox the screen is narrowed to, else the person's own.
	const { data: mailboxes } = useMailboxes();
	const named = mailboxId ?? scopeOf(search);
	const unknownMailbox = mailboxes && named && !mailboxes.some((box) => box.id === named) ? named : null;
	const composeFrom = unknownMailbox ? actor?.mailbox : mailboxId ?? scopeOf(search) ?? actor?.mailbox;

	const route = pathname + search;
	const previousRoute = useRef(route);
	useEffect(() => {
		if (previousRoute.current !== route) close();
		previousRoute.current = route;
	}, [route, close]);
	useEffect(() => {
		if (account) setThemePreference(account.preferences.theme);
	}, [account]);

	// A link followed inside the app lands on today's form of it, like one opened cold (routes/global.tsx).
	const canonical = canonicalPath(pathname, search);
	if (canonical) return <Navigate to={canonical} replace />;

	return (
		<div data-mail-shell className="flex h-dvh min-w-0 overflow-hidden bg-kumo-base">
			<MailKeyboardController />
			{/* Narrower than md the navigation is a drawer in the overlay layer (Escape, the backdrop and focus come with it). */}
			{narrow ? (
				<Dialog.Root open={open} onOpenChange={(next) => { if (!next) close(); }}>
					<Dialog.Portal>
						<Dialog.Backdrop className="fixed inset-0 bg-kumo-overlay opacity-80" />
						<Dialog.Popup id="mail-navigation" aria-label="Mail menu" className="fixed inset-y-0 start-0 flex w-64 max-w-[85vw] flex-col border-e border-kumo-line bg-kumo-recessed outline-none"
							onClick={(event) => { if ((event.target as Element).closest("a")) close(); }}>
							<Sidebar backgroundReady={settled} />
						</Dialog.Popup>
					</Dialog.Portal>
				</Dialog.Root>
			) : (
				<div id="mail-navigation" className="hidden w-64 shrink-0 flex-col border-e border-kumo-line bg-kumo-recessed md:flex">
					<Sidebar backgroundReady={settled} />
				</div>
			)}
			<div className="flex min-w-0 flex-1 flex-col">
				<Header />
				{/* Offered over a list, never over a message someone came to read or a page of settings. */}
				{actor?.role === "AGENT" && listView && <NewDeviceOffer key={actor.email} email={actor.email} />}
				{settled && <Suspense><ShellBackground mailboxId={mailboxId} route={route} isAdmin={actor?.role === "ADMIN"} /></Suspense>}
				<main className="min-h-0 min-w-0 flex-1 overflow-hidden">
					{unknownMailbox ? <NoSuchMailbox mailbox={unknownMailbox} pathname={pathname} search={search} /> : <Outlet />}
				</main>
				<ToastSlot rank={0} className={phoneCompose ? "pb-2" : "pb-safe"} />
				{phoneCompose && <div data-mail-compose-entry className="flex shrink-0 justify-end border-t border-kumo-line bg-kumo-base px-3 pt-2 pb-safe md:hidden">
					<Button variant="primary" icon={<PencilSimpleIcon size={17} />} onClick={() => startCompose()}>Compose</Button>
				</div>}
			</div>
			{composing && <Suspense fallback={<div className={COMPOSE_WINDOW}><div className={`${COMPOSE_FRAME} p-4`}><SkeletonRows lines count={3} label="Opening the composer" /></div></div>}><ComposeEmail mailboxId={composeFrom} /></Suspense>}
		</div>
	);
}
