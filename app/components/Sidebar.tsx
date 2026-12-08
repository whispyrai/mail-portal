import { Button, Dialog, DropdownMenu, Input } from "@cloudflare/kumo";
import {
	ArchiveIcon, CaretDownIcon, ClockIcon, EnvelopeSimpleIcon, FileTextIcon, FolderSimpleIcon,
	PaperPlaneTiltIcon, PencilSimpleIcon, PlusIcon, TagIcon, TrayIcon, TrashIcon, WarningCircleIcon, XIcon,
} from "@phosphor-icons/react";
import { skipToken, useQuery } from "@tanstack/react-query";
import { lazy, Suspense, useState, type FormEvent, type ReactNode } from "react";
import { Link, NavLink, useParams, useSearchParams } from "react-router";
import { Folders, getFolderDisplayName } from "shared/folders";
import { useCurrentActor } from "~/queries/shell";
import { useCreateFolder, useFolders } from "~/queries/folders";
import { useLabels } from "~/queries/labels";
import { useMailbox, useMailboxes } from "~/queries/mailboxes";
import { useUIStore } from "~/hooks/useUIStore";
import { useBrand } from "~/hooks/useBrand";
import { mailboxPath } from "~/lib/mail-path";
import BrandLogo from "./BrandLogo";
import { Initials } from "./ui/PersonChip";
import { Sheet, useIsPhone } from "./ui/Sheet";
import { ApiError } from "~/services/api-request";
import type { Mailbox } from "~/types";

const ManageLabelsDialog = lazy(() => import("./labels/ManageLabelsDialog"));

const folders = [
	[Folders.INBOX, TrayIcon], [Folders.SENT, PaperPlaneTiltIcon], [Folders.DRAFT, FileTextIcon],
	[Folders.OUTBOX, TrayIcon], [Folders.ARCHIVE, ArchiveIcon], [Folders.TRASH, TrashIcon],
	[Folders.SPAM, WarningCircleIcon],
] as const;

const navClass = (active: boolean) => `flex min-w-0 items-center gap-2 rounded-md px-2.5 py-1.5 text-sm focus-visible:outline-2 focus-visible:outline-kumo-ring ${active ? "bg-kumo-fill font-semibold text-kumo-default" : "text-kumo-strong hover:bg-kumo-tint"}`;

function NavRow({ to, name, icon, unread, attentionCount, active }: { to: string; name: string; icon: ReactNode; unread?: number; attentionCount?: number; active?: boolean }) {
	return <NavLink to={to} className={({ isActive }) => navClass(active ?? isActive)} aria-current={active === undefined ? undefined : active ? "page" : false}>
		<span className="shrink-0" aria-hidden="true">{icon}</span>
		<span dir="auto" className="min-w-0 flex-1 truncate [text-align:match-parent]">{name}</span>
		{Boolean(attentionCount) && <span className="shrink-0 rounded-full bg-kumo-danger-tint px-1.5 text-xs font-medium text-kumo-danger" aria-label={`${attentionCount} deliveries need attention`}>{attentionCount}</span>}
		{Boolean(unread) && <span dir="ltr" className="text-xs tabular-nums text-kumo-subtle" aria-label={`${unread} unread`}>{unread}</span>}
	</NavLink>;
}

function MailboxFolders({ mailbox, expanded, single, backgroundReady }: { mailbox: Mailbox; expanded: boolean; single: boolean; backgroundReady: boolean }) {
	const { folder } = useParams();
	const [params] = useSearchParams();
	const labelId = params.get("label_id");
	const boxes = useFolders(expanded || backgroundReady ? mailbox.id : undefined);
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
		{!single && <NavRow to={mailboxPath(mailbox.id)} icon={<EnvelopeSimpleIcon size={16} />} name={mailbox.email} unread={unread} active={expanded} />}
		{expanded && <div className={`grid gap-0.5 ${single ? "" : "ps-2"}`}>
			{folders.map(([id, Icon]) => (id !== Folders.OUTBOX || folder === Folders.OUTBOX || Boolean(outbox && (outbox.pending || outbox.failed))) && <NavRow key={id} to={mailboxPath(mailbox.id, id)} name={getFolderDisplayName(id)} icon={<Icon size={15} />} unread={id === Folders.OUTBOX ? undefined : known.get(id)?.unreadCount} attentionCount={id === Folders.OUTBOX ? outbox?.failed : undefined} active={folder === id && !labelId} />)}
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
			<Dialog>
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

function AccountMenu({ email, name, admin }: { email: string; name?: string; admin: boolean }) {
	const { quizEnabled } = useBrand();
	const phone = useIsPhone();
	const [open, setOpen] = useState(false);
	const actions = [
		{ label: "Settings", to: "/settings/account" },
		...(admin ? [{ label: "Team", to: "/team/people" }] : []),
		...(quizEnabled ? [{ label: "Monthly Quiz", href: admin ? "/admin/quizzes" : "/quizzes" }] : []),
	];
	const signOut = () => document.querySelector<HTMLFormElement>("#mail-sign-out")?.requestSubmit();
	const identity = <><Initials name={name || email} /><span className="min-w-0 flex-1 text-start">{name && <span dir="auto" className="block truncate font-medium">{name}</span>}<span dir="ltr" className="block truncate text-xs text-kumo-subtle">{email}</span></span><CaretDownIcon size={14} className="shrink-0" aria-hidden="true" /><span className="sr-only">Account menu</span></>;
	return <div className="shrink-0 border-t border-kumo-line p-2 pb-safe">
		<form id="mail-sign-out" action="/logout" method="post" hidden />
		{phone ? <>
			<Button variant="ghost" className="w-full justify-start" onClick={() => setOpen(true)}>{identity}</Button>
			<Sheet open={open} onOpenChange={setOpen} title="Account">
				{actions.map(({ label, to, href }) => to ? <Link key={label} to={to} onClick={() => setOpen(false)} className={navClass(false)}>{label}</Link> : <a key={label} href={href} className={navClass(false)}>{label}</a>)}
				<Button variant="ghost" className="w-full justify-start" onClick={signOut}>Sign out</Button>
			</Sheet>
		</> : <DropdownMenu>
			<DropdownMenu.Trigger render={<Button variant="ghost" className="w-full justify-start">{identity}</Button>} />
			<DropdownMenu.Content side="top" align="start">
				{actions.map(({ label, to, href }) => to ? <DropdownMenu.LinkItem key={label} render={<Link to={to} />}>{label}</DropdownMenu.LinkItem> : <DropdownMenu.LinkItem key={label} href={href}>{label}</DropdownMenu.LinkItem>)}
				<DropdownMenu.Item onClick={signOut}>Sign out</DropdownMenu.Item>
			</DropdownMenu.Content>
		</DropdownMenu>}
	</div>;
}

function ComposeMenu({ mailboxId, onCompose }: { mailboxId?: string; onCompose(): void }) {
	const phone = useIsPhone();
	const [open, setOpen] = useState(false);
	const bulkPath = mailboxId ? mailboxPath(mailboxId, "bulk") : null;
	const trigger = <Button variant="primary" shape="square" icon={<CaretDownIcon size={15} />} aria-label="Compose options" className="rounded-s-none" disabled={!mailboxId} onClick={phone ? () => setOpen(true) : undefined} />;
	if (phone) return <>
		{trigger}
		<Sheet open={open} onOpenChange={setOpen} title="Compose Options">
			<Button variant="ghost" className="w-full justify-start" onClick={() => { setOpen(false); onCompose(); }}>New email</Button>
			{bulkPath && <Link to={bulkPath} onClick={() => setOpen(false)} className={navClass(false)}>Bulk send</Link>}
		</Sheet>
	</>;
	return <DropdownMenu>
		<DropdownMenu.Trigger render={trigger} />
		<DropdownMenu.Content align="end">
			<DropdownMenu.Item onClick={onCompose}>New email</DropdownMenu.Item>
			{bulkPath && <DropdownMenu.LinkItem render={<Link to={bulkPath} />}>Bulk send</DropdownMenu.LinkItem>}
		</DropdownMenu.Content>
	</DropdownMenu>;
}

export default function Sidebar({ backgroundReady }: { backgroundReady: boolean }) {
	const { mailboxId } = useParams();
	const { data: actor } = useCurrentActor();
	const boxes = useMailboxes();
	const own = useMailbox(backgroundReady ? actor?.mailbox : undefined);
	const startCompose = useUIStore((store) => store.startCompose);
	const close = useUIStore((store) => store.closeSidebar);
	const ordered = [...(boxes.data ?? [])].sort((a, b) => Number(b.id === actor?.mailbox) - Number(a.id === actor?.mailbox) || Number(a.type === "SHARED") - Number(b.type === "SHARED"));
	const selected = mailboxId ?? actor?.mailbox;
	return <>
		<div className="flex items-center justify-between gap-2 px-4 py-4">
			<BrandLogo />
			<Button variant="ghost" shape="square" icon={<XIcon size={17} />} aria-label="Close mail menu" onClick={close} className="md:hidden" />
		</div>
		<nav aria-label="Mail" className="min-h-0 flex-1 overflow-y-auto px-3 pb-3">
			<div className="mb-4 flex gap-px">
				<Button variant="primary" icon={<PencilSimpleIcon size={16} />} className="min-w-0 flex-1 justify-start rounded-e-none" disabled={!selected} onClick={() => startCompose()}>Compose</Button>
				<ComposeMenu mailboxId={selected} onCompose={() => startCompose()} />
			</div>
			<div className="grid gap-0.5">
				<NavRow to="/inbox" name="All Inboxes" icon={<TrayIcon size={17} />} />
				<NavRow to="/follow-up" name="Follow Up" icon={<PaperPlaneTiltIcon size={17} />} />
				<NavRow to="/later" name="Later" icon={<ClockIcon size={17} />} />
			</div>
			<div className="mt-4 grid gap-1 border-t border-kumo-line pt-3">
				{ordered.length > 1 && <h2 className="px-2.5 pb-1 text-xs font-semibold text-kumo-subtle">Mailboxes</h2>}
				{boxes.isError && <Button variant="ghost" size="sm" onClick={() => void boxes.refetch()}>Retry mailboxes</Button>}
				{ordered.map((box) => <MailboxFolders key={box.id} mailbox={box} backgroundReady={backgroundReady} expanded={ordered.length === 1 || selected === box.id} single={ordered.length === 1} />)}
			</div>
		</nav>
		{actor && <AccountMenu email={actor.email} name={own.data?.settings?.fromName} admin={actor.role === "ADMIN"} />}
	</>;
}
