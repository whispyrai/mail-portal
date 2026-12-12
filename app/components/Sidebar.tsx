import { Button, DropdownMenu } from "@cloudflare/kumo";
import {
	ArchiveIcon, CaretDownIcon, ClockIcon, DotsThreeIcon, FileTextIcon, GearSixIcon, MoonIcon, PaperPlaneTiltIcon, PencilSimpleIcon,
	MailboxIcon, ShieldWarningIcon, SignOutIcon, SunIcon, TrashIcon, TrayIcon, UsersIcon, XIcon,
} from "@phosphor-icons/react";
import { skipToken, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { NavLink, useLocation, useNavigate, useParams, useSearchParams } from "react-router";
import { Folders, getFolderDisplayName } from "shared/folders";
import { teamApi } from "shared/team-api";
import { useCurrentActor, useSavePreferences } from "~/queries/shell";
import { useFolders } from "~/queries/folders";
import { useMailbox, useMailboxes } from "~/queries/mailboxes";
import { useUIStore } from "~/hooks/useUIStore";
import { mailboxPath } from "~/lib/mail-path";
import BrandLogo from "./BrandLogo";
import { Initials } from "./ui/PersonChip";
import { useIsPhone } from "./ui/Sheet";
import type { Mailbox } from "~/types";

/** The folders a person goes back to now and then, folded under More so the list stays the Inbox's. */
const MORE = [[Folders.DRAFT, FileTextIcon], [Folders.ARCHIVE, ArchiveIcon], [Folders.TRASH, TrashIcon], [Folders.JUNK, ShieldWarningIcon]] as const;

const navClass = (active: boolean) => `flex min-w-0 items-center gap-2 rounded-md px-2.5 py-1.5 text-sm focus-visible:outline-2 focus-visible:outline-kumo-ring ${active ? "bg-kumo-fill font-semibold text-kumo-default" : "text-kumo-strong hover:bg-kumo-tint"}`;

function NavRow({ to, name, icon, count, attentionCount, active }: { to: string; name: ReactNode; icon: ReactNode; count?: number; attentionCount?: number; active: boolean }) {
	return <NavLink to={to} className={navClass(active)} aria-current={active ? "page" : undefined}>
		<span className="shrink-0" aria-hidden="true">{icon}</span>
		<span dir="auto" className="min-w-0 flex-1 truncate [text-align:match-parent]">{name}</span>
		{Boolean(count) && <span dir="ltr" className="text-xs tabular-nums text-kumo-subtle" aria-label={`${count} unread`}>{count}</span>}
		{Boolean(attentionCount) && <span dir="ltr" className="shrink-0 rounded-full bg-kumo-danger-tint px-1.5 text-xs font-medium tabular-nums text-kumo-danger" aria-label={`${attentionCount} deliveries need attention`}>{attentionCount}</span>}
	</NavLink>;
}

/** An address with the part before the @ kept whole: every address shares the domain. */
const Address = ({ email }: { email: string }) => <span dir="ltr" className="flex min-w-0 flex-1 text-start">
	<span className="max-w-full shrink-0 truncate">{email.split("@")[0]}</span><span className="min-w-0 truncate text-kumo-subtle">@{email.split("@")[1]}</span>
</span>;

function AccountMenu({ email, name, loading, admin }: { email: string; name?: string | null; loading: boolean; admin: boolean }) {
	const phone = useIsPhone();
	const navigate = useNavigate();
	const [open, setOpen] = useState(false);
	const save = useSavePreferences();
	const dark = typeof document !== "undefined" && document.documentElement.dataset.mode === "dark";
	const signOut = () => document.querySelector<HTMLFormElement>("#mail-sign-out")?.requestSubmit();
	const items = [
		{ key: "settings", label: "Settings", icon: <GearSixIcon size={16} />, run: () => navigate("/settings/you") },
		...(admin ? [{ key: "team", label: "Team", icon: <UsersIcon size={16} />, run: () => navigate("/team/people") }] : []),
		{ key: "theme", label: dark ? "Light mode" : "Dark mode", icon: dark ? <SunIcon size={16} /> : <MoonIcon size={16} />, run: () => save.mutate({ theme: dark ? "light" : "dark" }) },
		{ key: "sign-out", label: "Sign out", icon: <SignOutIcon size={16} />, run: signOut },
	];
	const identity = <><span className="sr-only">Account menu for </span><Initials name={name || email} /><span className="min-w-0 flex-1 text-start">{name ? <span dir="auto" className="block truncate font-medium">{name}</span> : loading && <span aria-hidden="true" className="flex h-5 items-center"><span className="h-3 w-24 animate-pulse rounded bg-kumo-fill motion-reduce:animate-none" /></span>}{email ? <span dir="ltr" className="block truncate text-xs text-kumo-subtle">{email}</span> : <span aria-hidden="true" className="flex h-4 items-center"><span className="h-2.5 w-32 animate-pulse rounded bg-kumo-fill motion-reduce:animate-none" /></span>}</span><CaretDownIcon size={14} className="shrink-0" aria-hidden="true" /></>;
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

/** An admin's way into a shared mailbox the admin does not belong to; a teammate's own mailbox opens from Team. */
function SharedSwitcher({ boxes, current }: { boxes: Mailbox[]; current: string | null }) {
	const navigate = useNavigate();
	const active = boxes.find((box) => box.id === current);
	return <DropdownMenu>
		<DropdownMenu.Trigger render={<Button variant="ghost" size="sm" className={`w-full justify-start ${active ? "font-semibold" : "text-kumo-strong"}`} icon={<MailboxIcon size={15} />}>
			<span className="min-w-0 flex-1 truncate text-start">{active ? <Address email={active.email} /> : "Shared Mailboxes"}</span>
			<CaretDownIcon size={12} aria-hidden="true" />
		</Button>} />
		{/* Above the phone's navigation drawer (z-40) it opens from. */}
		<DropdownMenu.Content align="start" style={{ zIndex: 50 }}>
			{boxes.map((box) => <DropdownMenu.Item key={box.id} onClick={() => navigate(mailboxPath(box.id))}><bdi dir="ltr">{box.email}</bdi></DropdownMenu.Item>)}
		</DropdownMenu.Content>
	</DropdownMenu>;
}

const noChange = () => () => {};

export default function Sidebar({ backgroundReady }: { backgroundReady: boolean }) {
	const params = useParams();
	const [search] = useSearchParams();
	const { pathname } = useLocation();
	const { data: actor } = useCurrentActor();
	const boxes = useMailboxes();
	const own = useMailbox(backgroundReady ? actor?.mailbox : undefined);
	const startCompose = useUIStore((store) => store.startCompose);
	const close = useUIStore((store) => store.closeSidebar);
	const queryClient = useQueryClient();
	// The person's own mail first (their mailbox, then the shared ones they belong to); what only an admin opens is apart.
	const ordered = [...(boxes.data ?? [])].sort((a, b) => Number(b.id === actor?.mailbox) - Number(a.id === actor?.mailbox) || Number(a.type === "SHARED") - Number(b.type === "SHARED"));
	const mine = ordered.filter((box) => box.mine !== false);
	const team = ordered.filter((box) => box.mine === false);
	const sharedElsewhere = team.filter((box) => box.type === "SHARED");
	const filter = search.get("mailbox");
	const inInbox = pathname === "/inbox" || pathname.startsWith("/inbox/");
	// Sent and the folders under More belong to one mailbox: the one in view, else the person's own.
	const current = (pathname.startsWith("/mailbox/") ? params.mailboxId : filter) ?? null;
	const folderBox = current ?? actor?.mailbox;
	const folderOpen = pathname.startsWith("/mailbox/") ? params.folder : undefined;
	const counts = useFolders(folderBox, backgroundReady);
	const unread = (id: string) => counts.data?.find((row) => row.id === id)?.unreadCount;
	// The change feed fills this; a send that failed shows on Sent, where it waits for a retry.
	const { data: outbox } = useQuery<{ pending: number; failed: number }>({ queryKey: ["sidebar-outbox", folderBox], queryFn: skipToken, enabled: Boolean(folderBox) });
	const [more, setMore] = useState(false);
	const moreOpen = more || MORE.some(([id]) => id === folderOpen);
	// The first client render matches the server's, which never has the mailboxes: a cold link can hydrate after they arrive.
	const hydrated = useSyncExternalStore(noChange, () => true, () => false);
	const ready = hydrated && actor && !boxes.isPending;
	// An admin arriving in a teammate's mailbox, from Team, here or a link: Team Activity says so.
	const visiting = ready && current && team.some((box) => box.id === current) ? current : null;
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
			<Button variant="primary" icon={<PencilSimpleIcon size={16} />} className="mb-4 hidden w-full min-w-0 justify-start md:inline-flex" disabled={!folderBox} onClick={() => { startCompose(); close(); }}>Compose</Button>
			{/* Which rows exist depends on the account and its mailboxes, so the rows wait for both rather than arriving one by one. */}
			{!ready ? <div aria-hidden="true" className="grid gap-3 px-2.5 pt-2">{[0, 1, 2, 3].map((row) => <span key={row} className="h-4 w-3/4 animate-pulse rounded bg-kumo-fill motion-reduce:animate-none" />)}</div> : <>
				<div className="grid gap-0.5">
					<NavRow to="/inbox" name="Inbox" icon={<TrayIcon size={17} />} active={inInbox && !filter} />
					<NavRow to="/later" name="Later" icon={<ClockIcon size={17} />} active={pathname.startsWith("/later")} />
					{folderBox && <NavRow to={mailboxPath(folderBox, Folders.SENT)} name="Sent" icon={<PaperPlaneTiltIcon size={17} />} attentionCount={outbox?.failed} active={folderOpen === Folders.SENT || folderOpen === Folders.OUTBOX} />}
					<button type="button" aria-expanded={moreOpen} onClick={() => setMore(!moreOpen)} className={navClass(false)}>
						<DotsThreeIcon size={17} aria-hidden="true" /><span className="flex-1 text-start">More</span>
						<CaretDownIcon size={12} aria-hidden="true" className={moreOpen ? "rotate-180" : ""} />
					</button>
					{moreOpen && folderBox && <div className="grid gap-0.5 ps-3">
						{MORE.map(([id, Icon]) => <NavRow key={id} to={mailboxPath(folderBox, id)} name={getFolderDisplayName(id)} icon={<Icon size={15} />} active={folderOpen === id}
							count={id === Folders.DRAFT ? undefined : id === Folders.JUNK ? unread(id) : undefined} />)}
					</div>}
				</div>
				{/* A mailbox is a filter on the one Inbox, not a tree of folders. */}
				{mine.length > 1 && <div className="mt-4 grid gap-0.5 border-t border-kumo-line pt-3">
					<h2 className="px-2.5 pb-1 text-xs font-semibold text-kumo-subtle">Mailboxes</h2>
					{mine.map((box) => <NavRow key={box.id} to={mailboxPath(box.id)} name={<Address email={box.email} />} icon={<TrayIcon size={15} />} active={inInbox && filter === box.id} />)}
				</div>}
				{sharedElsewhere.length > 0 && <div className="mt-4 border-t border-kumo-line pt-3"><SharedSwitcher boxes={sharedElsewhere} current={current} /></div>}
			</>}
		</nav>
		{/* Drawn at its full height before the account arrives, so nothing above it moves when it does. */}
		<AccountMenu key={pathname} email={actor?.email ?? ""} name={own.data?.settings?.fromName ?? actor?.name} loading={!actor} admin={actor?.role === "ADMIN"} />
	</>;
}
