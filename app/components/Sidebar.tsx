import { Button, DropdownMenu } from "@cloudflare/kumo";
import {
	CaretDownIcon, CheckIcon, ClockIcon, FileTextIcon, GearSixIcon, MoonIcon, PaperPlaneTiltIcon, PencilSimpleIcon,
	ShieldWarningIcon, SignOutIcon, SunIcon, TrashIcon, TrayIcon, UsersIcon, XIcon,
} from "@phosphor-icons/react";
import { useQueryClient } from "@tanstack/react-query";
import { lazy, Suspense, useEffect, useState, type ReactNode } from "react";
import { NavLink, useLocation, useParams } from "react-router";
import { teamApi } from "shared/team-api";
import { useCurrentActor, useSavePreferences } from "~/queries/shell";
import { useOperations } from "~/queries/operations";
import { needsAttention } from "../../shared/operation.ts";
import { useMailbox, useMailboxes } from "~/queries/mailboxes";
import { useUIStore } from "~/hooks/useUIStore";
import { LIST_NAMES, LISTS, listOfPath, listPath, pathOf, scopeOf, type List } from "~/lib/mail-path";
import { useBrand } from "~/hooks/useBrand";
import BrandLogo from "./BrandLogo";
import { Initials } from "./ui/PersonChip";
import { useIsPhone } from "./ui/Sheet";
import { BidiText } from "~/components/ui/BidiText";

// Only a Member of a brand with quizzes fetches the row (and the quiz query); everyone else boots without it.
const QuizNavRow = lazy(() => import("./quizzes/QuizNavRow"));

/** Every list, each one tap away: nothing folded away to guess at. */
const ICONS: Record<List, typeof TrayIcon> = {
	inbox: TrayIcon, later: ClockIcon, sent: PaperPlaneTiltIcon, drafts: FileTextIcon, done: CheckIcon, junk: ShieldWarningIcon, trash: TrashIcon,
};

const navClass = (active: boolean) => `flex min-w-0 items-center gap-2 rounded-md px-2.5 py-1.5 text-sm focus-visible:outline-2 focus-visible:outline-kumo-ring ${active ? "bg-kumo-fill font-semibold text-kumo-default" : "text-kumo-strong hover:bg-kumo-tint"}`;

export function NavRow({ to, name, icon, attentionCount, dot, active }: { to: string; name: ReactNode; icon: ReactNode; attentionCount?: number; dot?: boolean; active: boolean }) {
	return <NavLink to={to} className={navClass(active)} aria-current={active ? "page" : undefined}>
		<span className="shrink-0" aria-hidden="true">{icon}</span>
		<span dir="auto" className="min-w-0 flex-1 truncate [text-align:match-parent]">{name}</span>
		{dot && <span role="img" aria-label="Quiz available" className="size-2 shrink-0 rounded-full bg-kumo-brand" />}
		{Boolean(attentionCount) && <span dir="ltr" className="shrink-0 rounded-full bg-kumo-danger-tint px-1.5 text-xs font-medium tabular-nums text-kumo-danger" aria-label={`${attentionCount} deliveries need attention`}>{attentionCount}</span>}
	</NavLink>;
}

/** The account: the theme and signing out. Settings and Team are rows of the sidebar itself. */
function AccountMenu({ email, name, loading }: { email: string; name?: string | null; loading: boolean }) {
	const phone = useIsPhone();
	const [open, setOpen] = useState(false);
	const save = useSavePreferences();
	const dark = typeof document !== "undefined" && document.documentElement.dataset.mode === "dark";
	const signOut = () => document.querySelector<HTMLFormElement>("#mail-sign-out")?.requestSubmit();
	const items = [
		{ key: "theme", label: dark ? "Light mode" : "Dark mode", icon: dark ? <SunIcon size={16} /> : <MoonIcon size={16} />, run: () => save.mutate({ theme: dark ? "light" : "dark" }) },
		{ key: "sign-out", label: "Sign out", icon: <SignOutIcon size={16} />, run: signOut },
	];
	const identity = <><span className="sr-only">Account menu for </span><Initials name={name || email} /><span className="min-w-0 flex-1 text-start">{name ? <BidiText as="span" text={name} className="block truncate font-medium" /> : loading && <span aria-hidden="true" className="flex h-5 items-center"><span className="h-3 w-24 animate-pulse rounded bg-kumo-fill motion-reduce:animate-none" /></span>}{email ? <span dir="ltr" className="block truncate text-xs text-kumo-subtle">{email}</span> : <span aria-hidden="true" className="flex h-4 items-center"><span className="h-2.5 w-32 animate-pulse rounded bg-kumo-fill motion-reduce:animate-none" /></span>}</span><CaretDownIcon size={14} className="shrink-0" aria-hidden="true" /></>;
	return <div className="shrink-0 border-t border-kumo-line p-2 pb-safe">
		<form id="mail-sign-out" action="/logout" method="post" hidden />
		{phone ? <>
			{open && <div className="grid gap-0.5 pb-1">
				{items.map((item) => <Button key={item.key} variant="ghost" icon={item.icon} className="w-full justify-start" onClick={() => { setOpen(false); item.run(); }}>{item.label}</Button>)}
			</div>}
			<Button variant="ghost" aria-expanded={open} className="w-full justify-start" onClick={() => setOpen(!open)}>{identity}</Button>
		</> : <DropdownMenu open={open} onOpenChange={setOpen}>
			<DropdownMenu.Trigger render={<Button variant="ghost" className="w-full justify-start">{identity}</Button>} />
			<DropdownMenu.Content side="inline-end" align="end">
				{items.map((item) => <DropdownMenu.Item key={item.key} icon={item.icon} className="gap-2" onClick={item.run}>{item.label}</DropdownMenu.Item>)}
			</DropdownMenu.Content>
		</DropdownMenu>}
	</div>;
}

export default function Sidebar({ backgroundReady }: { backgroundReady: boolean }) {
	const params = useParams();
	const { pathname, search } = useLocation();
	const { data: actor } = useCurrentActor();
	const { quizEnabled } = useBrand();
	const boxes = useMailboxes();
	const own = useMailbox(backgroundReady ? actor?.mailbox : undefined);
	const startCompose = useUIStore((store) => store.startCompose);
	const close = useUIStore((store) => store.closeSidebar);
	const queryClient = useQueryClient();
	// Every list keeps the mailbox the screen is narrowed to (the page header says which); none narrows to all of them.
	const scope = scopeOf(search);
	const open = listOfPath(pathname);
	// A send that failed shows on Sent, where it waits for a fix; one a resend answered no longer counts.
	const { data: failedSends } = useOperations((operations) => operations.filter((operation) => (!scope || operation.mailboxId === scope) && operation.kind !== "draft" && operation.kind !== "brief" && needsAttention(operation)).length);
	// An admin arriving in a teammate's mailbox, from Team, the header or a link: Team Activity says so.
	const current = params.mailboxId ?? scope;
	const visiting = current && boxes.data?.some((box) => box.id === current && box.mine === false) ? current : null;
	useEffect(() => {
		if (!visiting || actor?.role !== "ADMIN") return;
		void teamApi.openedMailbox(visiting).then(() => queryClient.invalidateQueries({ queryKey: ["team", "activity"] }), () => {});
	}, [visiting]);
	return <>
		<div className="flex items-center justify-between gap-2 px-4 py-4">
			<BrandLogo />
			<Button variant="ghost" shape="square" icon={<XIcon size={17} />} aria-label="Close mail menu" onClick={close} className="md:hidden" />
		</div>
		<nav aria-label="Mail" className="min-h-0 flex-1 overflow-y-auto px-3 pb-3">
			<Button variant="primary" icon={<PencilSimpleIcon size={16} />} className="mb-4 hidden w-full min-w-0 justify-start md:inline-flex" disabled={!actor} onClick={() => { startCompose(); close(); }}>Compose</Button>
			<div className="grid gap-0.5">
				{LISTS.map((list) => {
					const Icon = ICONS[list];
					return <NavRow key={list} to={listPath(list, scope)} name={LIST_NAMES[list]} icon={<Icon size={17} />} active={open === list} attentionCount={list === "sent" ? failedSends : undefined} />;
				})}
			</div>
			<div className="mt-4 grid gap-0.5 border-t border-kumo-line pt-3">
				<NavRow to={pathOf({ view: "settings", tab: "you", mailbox: scope })} name="Settings" icon={<GearSixIcon size={17} />} active={pathname.startsWith("/settings")} />
				{actor?.role === "ADMIN" && <NavRow to="/team/people" name="Team" icon={<UsersIcon size={17} />} active={pathname.startsWith("/team")} />}
				{quizEnabled && actor?.role === "AGENT" && <Suspense><QuizNavRow pathname={pathname} /></Suspense>}
			</div>
		</nav>
		{/* Drawn at its full height before the account arrives, so nothing above it moves when it does. */}
		<AccountMenu key={pathname} email={actor?.email ?? ""} name={own.data?.settings?.fromName ?? actor?.name} loading={!actor} />
	</>;
}
