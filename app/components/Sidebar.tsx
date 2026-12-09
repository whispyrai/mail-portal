import { installMailApp } from "~/components/settings/push-notifications/install-prompt";
import { Button, Dialog, DropdownMenu, Input } from "@cloudflare/kumo";
import {
	ArchiveIcon, TrayArrowUpIcon, ShieldWarningIcon, BellRingingIcon, CaretDownIcon, CaretRightIcon, ClockIcon, FileTextIcon, FolderSimpleIcon, GearSixIcon, UsersIcon,
	PaperPlaneTiltIcon, PencilSimpleIcon, PlusIcon, TagIcon, TrayIcon, TrashIcon, WarningCircleIcon, XIcon,
} from "@phosphor-icons/react";
import { skipToken, useQuery } from "@tanstack/react-query";
import { lazy, Suspense, useState, type FormEvent, type ReactNode } from "react";
import { NavLink, useLocation, useNavigate, useParams, useSearchParams } from "react-router";
import { Folders, getFolderDisplayName } from "shared/folders";
import { useCurrentActor } from "~/queries/shell";
import { useCreateFolder, useFolders } from "~/queries/folders";
import { useLabels } from "~/queries/labels";
import { useMailbox, useMailboxes } from "~/queries/mailboxes";
import { useUIStore } from "~/hooks/useUIStore";
import { mailboxPath } from "~/lib/mail-path";
import BrandLogo from "./BrandLogo";
import { Initials } from "./ui/PersonChip";
import { useIsPhone } from "./ui/Sheet";
import { ApiError } from "~/services/api-request";
import type { Mailbox } from "~/types";

const ManageLabelsDialog = lazy(() => import("./labels/ManageLabelsDialog"));

const folders = [
	[Folders.INBOX, TrayIcon], [Folders.SENT, PaperPlaneTiltIcon], [Folders.DRAFT, FileTextIcon],
	[Folders.OUTBOX, TrayArrowUpIcon], [Folders.ARCHIVE, ArchiveIcon], [Folders.TRASH, TrashIcon],
	[Folders.SUSPICIOUS, ShieldWarningIcon], [Folders.SPAM, WarningCircleIcon],
] as const;

const navClass = (active: boolean) => `flex min-w-0 items-center gap-2 rounded-md px-2.5 py-1.5 text-sm focus-visible:outline-2 focus-visible:outline-kumo-ring ${active ? "bg-kumo-fill font-semibold text-kumo-default" : "text-kumo-strong hover:bg-kumo-tint"}`;

/** Folders of mail already dealt with or sent: an unread count there reads as a total and means nothing to act on. */
const UNCOUNTED = new Set<string>([Folders.OUTBOX, Folders.ARCHIVE, Folders.SENT, Folders.TRASH]);

function NavRow({ to, name, icon, unread, attentionCount, active }: { to: string; name: string; icon: ReactNode; unread?: number; attentionCount?: number; active?: boolean }) {
	return <NavLink to={to} className={({ isActive }) => navClass(active ?? isActive)} aria-current={active === undefined ? undefined : active ? "page" : false}>
		<span className="shrink-0" aria-hidden="true">{icon}</span>
		<span dir="auto" className="min-w-0 flex-1 truncate [text-align:match-parent]">{name}</span>
		{Boolean(attentionCount) && <span className="shrink-0 rounded-full bg-kumo-danger-tint px-1.5 text-xs font-medium text-kumo-danger" aria-label={`${attentionCount} deliveries need attention`}>{attentionCount}</span>}
		{Boolean(unread) && <span dir="ltr" className="text-xs tabular-nums text-kumo-subtle" aria-label={`${unread} unread messages`}>{unread}</span>}
	</NavLink>;
}

function MailboxFolders({ mailbox, expanded, toggle, single, backgroundReady }: { mailbox: Mailbox; expanded: boolean; toggle(): void; single: boolean; backgroundReady: boolean }) {
	const { folder } = useParams();
	const [params] = useSearchParams();
	const labelId = params.get("label_id");
	const boxes = useFolders(mailbox.id, expanded || backgroundReady);
	const { data: outbox } = useQuery<{ pending: number; failed: number }>({ queryKey: ["sidebar-outbox", mailbox.id], queryFn: skipToken });
	const labels = useLabels(expanded ? mailbox.id : undefined);
	const [manageLabels, setManageLabels] = useState(false);
	const [newFolder, setNewFolder] = useState(false);
	const createFolder = useCreateFolder();
	const [name, setName] = useState("");
	const [operationId, setOperationId] = useState("");
	const known = new Map(boxes.data?.map((row) => [row.id, row]));
	const unread = known.get(Folders.INBOX)?.unreadCount;
	const custom = (boxes.data ?? []).filter(({ id }) => !Object.values(Folders).some((folderId) => folderId === id));
	const inFolder = folder ?? Folders.INBOX;
	const folderError = createFolder.error;
	const folderErrorMessage = folderError instanceof ApiError && folderError.status < 500
		? folderError.message
		: "Couldn’t confirm the folder was created. Choose Create folder again to recover it.";
	function addFolder(event: FormEvent) {
		event.preventDefault();
		if (!name.trim()) return;
		createFolder.mutate({ mailboxId: mailbox.id, name: name.trim(), operationId }, { onSuccess: () => setNewFolder(false) });
	}

	return <section className="grid gap-0.5">
		{!single && <Button variant="ghost" className="w-full min-w-0 justify-start" aria-expanded={expanded} onClick={toggle}>
			{expanded ? <CaretDownIcon size={15} /> : <CaretRightIcon size={15} className="rtl:rotate-180" />}
			<span dir="ltr" className="min-w-0 flex-1 truncate text-start">{mailbox.email}</span>
			{!expanded && Boolean(unread) && <span className="text-xs tabular-nums text-kumo-subtle" aria-label={`${unread} unread messages`}>{unread}</span>}
		</Button>}
		{expanded && <div className={`grid gap-0.5 ${single ? "" : "ps-2"}`}>
			{folders.map(([id, Icon]) => <NavRow key={id} to={mailboxPath(mailbox.id, id)} name={getFolderDisplayName(id)} icon={<Icon size={15} />} unread={UNCOUNTED.has(id) ? undefined : known.get(id)?.unreadCount} attentionCount={id === Folders.OUTBOX ? outbox?.failed : undefined} />)}
			{custom.map((row) => <NavRow key={row.id} to={mailboxPath(mailbox.id, row.id)} icon={<FolderSimpleIcon size={15} />} name={row.name} unread={row.unreadCount} />)}
			{labels.data?.map((row) => <NavRow key={row.id} to={`${mailboxPath(mailbox.id, inFolder)}?${new URLSearchParams({ label_id: row.id })}`} icon={<TagIcon size={15} />} name={row.name} active={labelId === row.id} />)}
			{boxes.isError && <Button variant="ghost" size="sm" onClick={() => void boxes.refetch()}>Retry folders</Button>}
			<div className="flex flex-wrap gap-1">
				<Button variant="ghost" size="sm" icon={<PlusIcon size={13} />} onClick={() => { createFolder.reset(); setName(""); setOperationId(crypto.randomUUID()); setNewFolder(true); }}>Folder</Button>
				<Button variant="ghost" size="sm" icon={<TagIcon size={13} />} onClick={() => setManageLabels(true)}>Labels</Button>
			</div>
		</div>}
		{manageLabels && <Suspense><ManageLabelsDialog mailboxId={mailbox.id} open={manageLabels} onOpenChange={setManageLabels} /></Suspense>}
		<Dialog.Root open={newFolder} onOpenChange={(open) => { if (!createFolder.isPending) setNewFolder(open); }}>
			<Dialog className="p-5 sm:p-6">
				<Dialog.Title>New Folder</Dialog.Title>
				<form onSubmit={addFolder} className="mt-4 grid gap-3">
					<Input label="Folder name" dir="auto" value={name} disabled={createFolder.isPending} onChange={(event) => { setName(event.target.value); setOperationId(crypto.randomUUID()); createFolder.reset(); }} required />
					{folderError && <p role="alert" className="text-sm text-kumo-danger">{folderErrorMessage}</p>}
					<div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
						<Button type="button" variant="secondary" className="w-full justify-center sm:w-auto" disabled={createFolder.isPending} onClick={() => setNewFolder(false)}>Cancel</Button>
						<Button type="submit" variant="primary" className="w-full justify-center sm:w-auto" loading={createFolder.isPending} disabled={createFolder.isPending}>Create folder</Button>
					</div>
				</form>
			</Dialog>
		</Dialog.Root>
	</section>;
}

function AccountMenu({ email, name }: { email: string; name?: string }) {
	const phone = useIsPhone();
	const [open, setOpen] = useState(false);
	const navigate = useNavigate();
	const install = () => {
		setOpen(false);
		if (!installMailApp()) navigate("/settings/notifications");
	};
	const signOut = () => document.querySelector<HTMLFormElement>("#mail-sign-out")?.requestSubmit();
	const identity = <><Initials name={name || email} /><span className="min-w-0 flex-1 text-start">{name && <span dir="auto" className="block truncate font-medium">{name}</span>}<span dir="ltr" className="block truncate text-xs text-kumo-subtle">{email}</span></span><CaretDownIcon size={14} className="shrink-0" aria-hidden="true" /><span className="sr-only">Account menu</span></>;
	return <div className="shrink-0 border-t border-kumo-line p-2 pb-safe">
		<form id="mail-sign-out" action="/logout" method="post" hidden />
		{phone ? <>
			{open && <div className="grid gap-1 pb-1">
				<Button variant="ghost" className="w-full justify-start" onClick={install}>Install app</Button>
				<Button variant="ghost" className="w-full justify-start" onClick={signOut}>Sign out</Button>
			</div>}
			<Button variant="ghost" aria-label={`Account menu for ${email}`} aria-expanded={open} className="w-full justify-start" onClick={() => setOpen(!open)}>{identity}</Button>
		</> : <DropdownMenu open={open} onOpenChange={setOpen}>
			<DropdownMenu.Trigger render={<Button variant="ghost" aria-label={`Account menu for ${email}`} className="w-full justify-start">{identity}</Button>} />
			<DropdownMenu.Content side="top" align="start">
				<DropdownMenu.Item onClick={install}>Install app</DropdownMenu.Item>
				<DropdownMenu.Item onClick={signOut}>Sign out</DropdownMenu.Item>
			</DropdownMenu.Content>
		</DropdownMenu>}
	</div>;
}

export default function Sidebar({ backgroundReady }: { backgroundReady: boolean }) {
	const { mailboxId } = useParams();
	const { pathname, search } = useLocation();
	const [expansion, setExpansion] = useState<Record<string, boolean>>({});
	const { data: actor } = useCurrentActor();
	const boxes = useMailboxes();
	const own = useMailbox(backgroundReady ? actor?.mailbox : undefined);
	const startCompose = useUIStore((store) => store.startCompose);
	const close = useUIStore((store) => store.closeSidebar);
	// The person's own mail first (their mailbox, then the shared ones they belong to); what only an admin can open comes after.
	const ordered = [...(boxes.data ?? [])].sort((a, b) => Number(b.id === actor?.mailbox) - Number(a.id === actor?.mailbox) || Number(b.mine !== false) - Number(a.mine !== false) || Number(a.type === "SHARED") - Number(b.type === "SHARED"));
	const mine = ordered.filter((box) => box.mine !== false);
	const team = ordered.filter((box) => box.mine === false);
	const selected = mailboxId ?? actor?.mailbox;
	const folderList = (box: Mailbox) => <MailboxFolders key={box.id} mailbox={box} backgroundReady={backgroundReady} expanded={ordered.length === 1 || (expansion[box.id] ?? selected === box.id)} toggle={() => setExpansion((current) => ({ ...current, [box.id]: !(current[box.id] ?? selected === box.id) }))} single={ordered.length === 1} />;
	return <>
		<div className="flex items-center justify-between gap-2 px-4 py-4">
			<BrandLogo />
			<Button variant="ghost" shape="square" icon={<XIcon size={17} />} aria-label="Close mail menu" onClick={close} className="md:hidden" />
		</div>
		<nav aria-label="Mail" className="min-h-0 flex-1 overflow-y-auto px-3 pb-3">
			<div className="mb-4 grid gap-1">
				<Button variant="primary" icon={<PencilSimpleIcon size={16} />} className="hidden min-w-0 flex-1 justify-start md:inline-flex" disabled={!selected} onClick={() => { startCompose(); close(); }}>Compose</Button>
				{selected && <NavRow to={mailboxPath(selected, "bulk")} name="Bulk Send" icon={<PaperPlaneTiltIcon size={16} />} />}
			</div>
			<div className="grid gap-0.5">
				{mine.length > 1 && <NavRow to="/inbox" name="All Inboxes" icon={<TrayIcon size={17} />} />}
				<NavRow to="/follow-up" name="Follow Up" icon={<BellRingingIcon size={17} />} />
				<NavRow to="/later" name="Later" icon={<ClockIcon size={17} />} />
			</div>
			<div className="mt-4 grid gap-1 border-t border-kumo-line pt-3">
				{ordered.length > 1 && <h2 className="px-2.5 pb-1 text-xs font-semibold text-kumo-subtle">{team.length ? "My Mailboxes" : "Mailboxes"}</h2>}
				{boxes.isError && <div className="px-2.5 py-1 text-sm text-kumo-subtle"><p>{boxes.isFetching ? "Trying again…" : "Couldn’t load your mailboxes."}</p>{!boxes.isFetching && <Button variant="ghost" size="sm" onClick={() => void boxes.refetch()}>Retry</Button>}</div>}
				{mine.map(folderList)}
			</div>
			{team.length > 0 && <div className="mt-4 grid gap-1 border-t border-kumo-line pt-3">
				<h2 className="px-2.5 pb-1 text-xs font-semibold text-kumo-subtle">Team Mailboxes</h2>
				{team.map(folderList)}
			</div>}
		</nav>
		<nav aria-label="Settings and team" className={`grid shrink-0 gap-0.5 border-t border-kumo-line px-3 py-2 ${actor?.role === "ADMIN" ? "grid-cols-2" : ""}`}>
			<NavRow to="/settings/account" name="Settings" icon={<GearSixIcon size={17} />} active={pathname.startsWith("/settings")} />
			{actor?.role === "ADMIN" && <NavRow to="/team/people" name="Team" icon={<UsersIcon size={17} />} active={pathname.startsWith("/team")} />}
		</nav>
		{actor && <AccountMenu key={pathname + search} email={actor.email} name={own.data?.settings?.fromName} />}
	</>;
}
