import { Button, Dialog, DropdownMenu, Input, Tooltip, useKumoToastManager } from "@cloudflare/kumo";
import { BellIcon, ClockCounterClockwiseIcon, DotsThreeIcon, UsersIcon } from "@phosphor-icons/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { data, Link, Navigate, useNavigate, useParams, type LoaderFunctionArgs } from "react-router";
import { teamApi } from "../../shared/team-api";
import type { Person, PersonRole } from "../../shared/team";
import { MailPage } from "~/components/global/MailPage";
import { fieldsFrom, Section, SubmitForm, TextFields } from "~/components/settings/SettingsFields";
import { useConfirm } from "~/components/ui/Confirm";
import { EmptyState } from "~/components/ui/EmptyState";
import { ErrorState } from "~/components/ui/ErrorState";
import { Moment } from "~/components/ui/Moment";
import { Initials } from "~/components/ui/PersonChip";
import { RecordTable } from "~/components/ui/RecordTable";
import { Select } from "~/components/ui/Select";
import { SkeletonRows } from "~/components/ui/SkeletonRows";
import { mailboxPath } from "~/lib/mail-path";
import { useCurrentActor } from "~/queries/shell";
import { teamSettings } from "~/queries/team-settings";
import NotFound from "./not-found";

const tabs = [
	{ value: "people", label: "People" }, { value: "shared-mailboxes", label: "Shared Mailboxes" },
	{ value: "company", label: "Company" }, { value: "ai-usage", label: "AI Usage" }, { value: "alerts", label: "Alerts" }, { value: "activity", label: "Activity" },
];

const peopleKey = ["team", "people"] as const;
const boxesKey = ["team", "mailboxes"] as const;

function TeamAddress({ address, className = "" }: { address: string; className?: string }) {
	return <Tooltip content={address} asChild><bdi dir="ltr" tabIndex={0} className={`inline-block max-w-full truncate align-bottom ${className}`}>{address}</bdi></Tooltip>;
}

function AdminDialog({ title, children }: { title: string; children: ReactNode }) {
	return <Dialog.Root open>
		<Dialog className="flex max-h-[90dvh] w-[calc(100%-2rem)] flex-col overflow-y-auto p-4 sm:w-96 sm:p-5">
			<Dialog.Title className="mb-4 shrink-0 text-base font-semibold">{title}</Dialog.Title>
			{children}
		</Dialog>
	</Dialog.Root>;
}

const roles = [{ value: "AGENT", label: "Member" }, { value: "ADMIN", label: "Admin" }] as const;

function AddPerson({ close, added }: { close(): void; added(): void }) {
	const [role, setRole] = useState<PersonRole>("AGENT");
	const nameInput = useRef<HTMLInputElement>(null);
	useEffect(() => {
		const frame = requestAnimationFrame(() => nameInput.current?.focus());
		return () => cancelAnimationFrame(frame);
	}, []);
	const cache = useQueryClient();
	return <AdminDialog title="Add Teammate">
		<SubmitForm label="Add teammate" cancel={close} submit={async (data) => {
			await teamApi.createPerson({ address: String(data.get("address")), name: String(data.get("name")), password: String(data.get("password")), role });
			void cache.invalidateQueries({ queryKey: peopleKey });
			void cache.invalidateQueries({ queryKey: ["mailboxes"] });
			added();
			close();
		}}>
			<Input ref={nameInput} autoFocus name="name" label="Name" dir="auto" required />
			<Input name="address" label="Email address" dir="ltr" type="email" required />
			<Input name="password" label="Password" type="password" autoComplete="new-password" minLength={8} required />
			<Select<PersonRole> label="Role" value={role} options={[...roles]} onChange={setRole} />
		</SubmitForm>
	</AdminDialog>;
}

function People({ actorEmail }: { actorEmail: string }) {
	const people = useQuery({ queryKey: peopleKey, queryFn: teamApi.people });
	const cache = useQueryClient();
	const ask = useConfirm();
	const toast = useKumoToastManager();
	const navigate = useNavigate();
	const [opening, setOpening] = useState<string>();
	const [openError, setOpenError] = useState("");
	const [add, setAdd] = useState(false);
	const [password, setPassword] = useState<Person | null>(null);
	const refresh = () => {
		void cache.invalidateQueries({ queryKey: peopleKey });
		void cache.invalidateQueries({ queryKey: ["team", "activity"] });
		void cache.invalidateQueries({ queryKey: ["mailboxes"] });
	};
	const rows = people.data?.people ?? [];
	const openMail = async (row: Person) => {
		setOpening(row.id);
		setOpenError("");
		try {
			await teamApi.openMailbox(row.id);
			void cache.invalidateQueries({ queryKey: ["team", "activity"] });
			navigate(mailboxPath(row.mailboxAddress));
		} catch {
			setOpenError("Couldn’t open the mailbox. Try again.");
		} finally { setOpening(undefined); }
	};
	const toggleAccess = (row: Person) => ask({
		title: row.isActive ? "Deactivate Teammate?" : "Reactivate Teammate?",
		description: row.isActive ? `${row.name || row.email} will be signed out on every device and stop receiving mail notifications. Their mailbox will keep receiving mail. Admins can read it.` : `${row.name || row.email} can sign in again with their password.`,
		confirmLabel: row.isActive ? "Deactivate" : "Reactivate",
		destructive: row.isActive,
		action: async () => {
			await (row.isActive ? teamApi.deactivate(row.id) : teamApi.reactivate(row.id));
			refresh();
			cache.setQueryData<{ people: Person[] }>(peopleKey, (previous) => previous && ({ people: previous.people.map((person) => person.id === row.id ? { ...person, isActive: !row.isActive } : person) }));
			toast.add({ title: row.isActive ? "Teammate deactivated" : "Teammate reactivated", description: row.isActive ? "Signed out on every device. Notifications are off." : undefined });
		},
	});
	const openButton = (row: Person) => <Button variant="ghost" size="sm" loading={opening === row.id} disabled={Boolean(opening)} onClick={() => void openMail(row)}>Open mail</Button>;
	const columns: { label: string; width?: string; render(row: Person): ReactNode }[] = [
		{ label: "Teammate", render: (row) => <div className="flex min-w-0 items-center gap-2.5"><Initials name={row.name || row.email} /><span className="min-w-0 flex-1">{row.name && <span dir="auto" className="block truncate font-medium">{row.name}</span>}<TeamAddress address={row.email} className="block text-start text-xs text-kumo-subtle" /></span></div> },
		{ label: "Role", width: "w-[14%]", render: (row) => row.role === "ADMIN" ? "Admin" : "Member" },
		{ label: "Status", width: "w-[26%]", render: (row) => row.isActive ? "Active" : <><span className="block">Deactivated</span><span className="block truncate text-xs text-kumo-subtle">Signed out · Notifications off</span></> },
		{ label: "Actions", width: "w-36", render: (row) => row.email !== actorEmail && <div className="flex items-center gap-1">
			{openButton(row)}
			<DropdownMenu>
				<DropdownMenu.Trigger render={<Button variant="ghost" shape="square" size="sm" icon={<DotsThreeIcon size={18} weight="bold" />} aria-label={`More for ${row.name || row.email}`} />} />
				<DropdownMenu.Content align="end">
					{row.isActive && <DropdownMenu.Item onClick={() => setPassword(row)}>Set password</DropdownMenu.Item>}
					<DropdownMenu.Item variant={row.isActive ? "danger" : "default"} onClick={() => toggleAccess(row)}>{row.isActive ? "Deactivate" : "Reactivate"}</DropdownMenu.Item>
				</DropdownMenu.Content>
			</DropdownMenu>
		</div> },
	];
	return <>
		<div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
			{people.data && <p className="text-sm text-kumo-subtle">{rows.length} {rows.length === 1 ? "teammate" : "teammates"}</p>}

			<Button variant="primary" onClick={() => setAdd(true)} className="w-full sm:ms-auto sm:w-auto">Add teammate</Button>
		</div>
		{openError && <p role="alert" className="mb-3 text-sm text-kumo-danger">{openError}</p>}
		{people.isPending ? <SkeletonRows count={4} /> : people.isError ? <ErrorState title="People Could Not Load" onRetry={() => void people.refetch()} /> :
			!rows.length ? <EmptyState title="Your Team Starts Here" icon={<UsersIcon size={20} />} /> :
			<RecordTable label="Teammates" rows={rows} rowKey={(row) => row.id} columns={columns} renderMobile={(row) => <div className="grid gap-1.5">
				{columns[0].render(row)}
				<div className="flex flex-wrap items-start gap-x-2 gap-y-1 text-xs text-kumo-subtle"><span>{columns[1].render(row)}</span><span>{columns[2].render(row)}</span></div>
				{row.email !== actorEmail && <div className="flex flex-wrap items-center gap-1">
					{openButton(row)}
					{row.isActive && <Button variant="ghost" size="sm" onClick={() => setPassword(row)}>Set password</Button>}
					<Button variant="ghost" size="sm" onClick={() => toggleAccess(row)}>{row.isActive ? "Deactivate" : "Reactivate"}</Button>
				</div>}
			</div>} />}
		{add && <AddPerson close={() => setAdd(false)} added={() => { refresh(); toast.add({ title: "Teammate added" }); }} />}
		{password && <AdminDialog title="Set Password">
			<p dir="auto" className="mb-3 text-sm text-kumo-subtle">{password.name || <TeamAddress address={password.email} />}</p>
			<SubmitForm label="Set password" saved="Password changed" cancel={() => setPassword(null)} submit={async (data) => { await teamApi.setPassword(password.id, String(data.get("password"))); setPassword(null); }}>
				<Input name="password" label="New password" type="password" minLength={8} required autoComplete="new-password" />
			</SubmitForm>
		</AdminDialog>}
	</>;
}

function Members({ mailboxId, address }: { mailboxId: string; address: string }) {
	const key = ["team", "members", mailboxId] as const;
	const query = useQuery({ queryKey: key, queryFn: () => teamSettings.members(mailboxId) });
	const people = useQuery({ queryKey: peopleKey, queryFn: teamApi.people });
	const [adding, setAdding] = useState(false);
	const [member, setMember] = useState("");
	const cache = useQueryClient();
	const ask = useConfirm();
	const refresh = () => {
		void cache.invalidateQueries({ queryKey: key });
		void cache.invalidateQueries({ queryKey: boxesKey });
		void cache.invalidateQueries({ queryKey: ["mailboxes"] });
	};
	const members = query.data?.members ?? [];
	const available = (people.data?.people ?? []).filter((person) => person.isActive && !members.some((row) => row.id === person.id));
	if (query.isError) return <ErrorState title="Members Could Not Load" onRetry={() => void query.refetch()} />;
	if (!query.data) return <SkeletonRows count={3} />;
	return <Section heading={`Members of ${address}`}>
		{available.length > 0 && <div><Button variant="secondary" onClick={() => { setMember(available[0].id); setAdding(true); }}>Add member</Button></div>}
		<RecordTable label="Mailbox members" rows={members} rowKey={(row) => row.id} columns={[
			{ label: "Email", render: (row) => <TeamAddress address={row.email} /> },
			{ label: "Access", render: (row) => row.isActive ? "Active" : <><p>Deactivated</p><p className="text-xs text-kumo-subtle">Signed out · Notifications off</p></> },
			{ label: "Actions", render: (row) => <Button variant="ghost" size="sm" onClick={() => ask({
				title: "Remove Mailbox Member?", description: `${row.email} will lose access to this mailbox.`, confirmLabel: "Remove", destructive: true,
				action: async () => { await teamSettings.removeMember(mailboxId, row.id); refresh(); },
			})}>Remove</Button> },
		]} />
		{adding && <AdminDialog title="Add Mailbox Member">
			<SubmitForm label="Add member" saved="Member added" cancel={() => setAdding(false)} submit={async () => {
				await teamSettings.addMember(mailboxId, member);
				refresh();
				setAdding(false);
			}}><Select label="Teammate" value={member} options={available.map((person) => ({ value: person.id, label: person.name || person.email, detail: person.name ? person.email : undefined }))} onChange={setMember} /></SubmitForm>
		</AdminDialog>}
	</Section>;
}

function SharedMailboxes() {
	const boxes = useQuery({ queryKey: boxesKey, queryFn: teamApi.mailboxes });
	const cache = useQueryClient();
	const [selected, setSelected] = useState("");
	const [create, setCreate] = useState(false);
	const rows = (boxes.data?.mailboxes ?? []).filter((row) => row.type === "SHARED");
	return <>
		<div className="mb-4 flex flex-col justify-between gap-3 sm:flex-row sm:items-center">
			{boxes.data && <p className="text-sm text-kumo-subtle">{rows.length} shared {rows.length === 1 ? "mailbox" : "mailboxes"}</p>}
			<Button variant="primary" className="w-full sm:ms-auto sm:w-auto" onClick={() => setCreate(true)}>Add shared mailbox</Button>
		</div>
		{boxes.isPending ? <SkeletonRows count={3} /> : boxes.isError ? <ErrorState title="Shared Mailboxes Could Not Load" onRetry={() => void boxes.refetch()} /> :
			!rows.length ? <EmptyState title="Add a Shared Mailbox" description="Give teammates one address they can read and reply from together." icon={<UsersIcon size={20} />} /> :
			<RecordTable label="Shared mailboxes" rows={rows} rowKey={(row) => row.id} columns={[
				{ label: "Address", render: (row) => <TeamAddress address={row.address} /> },
				{ label: "Members", render: (row) => row.memberCount },
				{ label: "Actions", render: (row) => <Button variant="ghost" size="sm" aria-expanded={selected === row.id} onClick={() => setSelected(selected === row.id ? "" : row.id)}>{selected === row.id ? "Hide members" : "View members"}</Button> },
			]} />}
		{rows.map((row) => row.id === selected && <Members key={row.id} mailboxId={row.id} address={row.address} />)}
		{create && <AdminDialog title="Add Shared Mailbox">
			<SubmitForm label="Add mailbox" saved="Shared mailbox added" cancel={() => setCreate(false)} submit={async (data) => {
				const box = await teamApi.createSharedMailbox(String(data.get("address")));
				void cache.invalidateQueries({ queryKey: boxesKey });
				void cache.invalidateQueries({ queryKey: ["mailboxes"] });
				setSelected(box.id);
				setCreate(false);
			}}><Input name="address" label="Email address" type="email" dir="ltr" required /></SubmitForm>
		</AdminDialog>}
	</>;
}

const companyFields = [
	["whatWeDo", "What we do", 800], ["whoWeWriteTo", "Who we write to", 800], ["neverSay", "Never say", 800],
	["rulesForFirstReplies", "What to offer in a first reply", 1200], ["tone", "Writing tone", 1200],
	["facts", "Facts the AI may use", 1200],
] as const;

function Company() {
	const key = ["team", "company"] as const;
	const query = useQuery({ queryKey: key, queryFn: teamSettings.company });
	const cache = useQueryClient();
	const [edit, setEdit] = useState(false);
	if (query.isError) return <ErrorState title="Company Notes Could Not Load" onRetry={() => void query.refetch()} />;
	if (!query.data) return <SkeletonRows count={5} />;
	const { notes } = query.data;
	return <Section heading="Company Notes" description="Guide what AI drafts say about your company.">
		{edit ? <AdminDialog title="Edit Company Notes"><SubmitForm label="Done" stickyActions cancel={() => setEdit(false)} saved="Company notes saved" submit={async (data) => {
			cache.setQueryData(key, await teamSettings.saveCompany(fieldsFrom(data, companyFields)));
			setEdit(false);
		}}><TextFields fields={companyFields} values={notes} /></SubmitForm></AdminDialog> :
			<><dl className="grid gap-4">{companyFields.map(([name, label]) => notes[name] && <div key={name}><dt className="text-sm font-semibold">{label}</dt><dd dir="auto" className="mt-1 whitespace-pre-wrap break-words text-sm text-kumo-strong">{notes[name]}</dd></div>)}</dl>
				<div><Button variant="secondary" onClick={() => setEdit(true)}>Edit company notes</Button></div></>}
	</Section>;
}

const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
function Usage() {
	const query = useQuery({ queryKey: ["team", "usage"], queryFn: teamSettings.usage });
	if (query.isError) return <ErrorState title="AI Usage Could Not Load" onRetry={() => void query.refetch()} />;
	if (!query.data) return <SkeletonRows count={4} />;
	const usage = query.data;
	const month = new Intl.DateTimeFormat("en-US", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(`${usage.month}-01T00:00:00Z`));
	return <Section heading={month}>
		<p className="text-sm"><strong className="text-base">{money.format(usage.spentUsd)}</strong> spent of {money.format(usage.budgetUsd)} monthly budget</p>
		<progress aria-label="Monthly AI budget used" value={Math.min(usage.spentUsd, usage.budgetUsd)} max={usage.budgetUsd} className="w-full accent-kumo-brand" />
		<p className="text-sm text-kumo-subtle">{money.format(usage.projectedUsd)} projected this month</p>
		{usage.paused && <p className="text-sm text-ai">AI is paused for this month’s budget.</p>}
		<RecordTable label="AI use by feature" rows={usage.features} rowKey={(row) => row.feature} columns={[
			{ label: "Feature", render: (row) => <span className="capitalize">{row.feature.replaceAll("_", " ")}</span> },
			{ label: "Requests", render: (row) => row.calls.toLocaleString("en-US") },
			{ label: "Input tokens", render: (row) => row.inputTokens.toLocaleString("en-US") },
			{ label: "Output tokens", render: (row) => row.outputTokens.toLocaleString("en-US") },
		]} />
	</Section>;
}

function Alerts() {
	const [status, setStatus] = useState<"open" | "resolved">("open");
	const cache = useQueryClient();
	const ask = useConfirm();
	const toast = useKumoToastManager();
	const query = useQuery({ queryKey: ["team", "alerts", status], queryFn: () => teamApi.alerts(status) });
	const rows = query.data?.alerts ?? [];
	return <>
		<Select<"open" | "resolved"> label="Show alerts" className="mb-4 max-w-xs" value={status} options={[{ value: "open", label: "Open" }, { value: "resolved", label: "Resolved" }]} onChange={setStatus} />
		{query.isPending ? <SkeletonRows count={4} /> : query.isError ? <ErrorState title="Alerts Could Not Load" description="The team’s alert history could not be opened." onRetry={() => void query.refetch()} /> :
			!rows.length ? <EmptyState title={status === "open" ? "All Clear" : "Resolved Alerts"} description={status === "open" ? "Mail delivery and AI alerts appear here." : "Alerts you resolve appear here."} icon={<BellIcon size={20} />} /> :
			<RecordTable label="Team alerts" rows={rows} rowKey={(row) => row.id} columns={[
				{ label: "Alert", render: (row) => <><p dir="auto" className="font-semibold">{row.title}</p><p dir="auto" className="mt-1 text-sm text-kumo-subtle">{row.detail}</p></> },
				{ label: "Last seen", render: (row) => <Moment date={new Date(row.lastSeenAt)} /> },
				{ label: "Occurrences", render: (row) => row.occurrences },
				...(status === "open" ? [{ label: "Actions", render: (row: typeof rows[number]) => <Button variant="ghost" size="sm" onClick={() => ask({
					title: "Resolve Alert?", confirmLabel: "Resolve", action: async () => {
						await teamApi.resolveAlert(row.id);
						void cache.invalidateQueries({ queryKey: ["team", "alerts"] });
						toast.add({ title: "Alert resolved" });
					},
				})}>Resolve</Button> }] : []),
			]} />}
	</>;
}

function Activity() {
	const activity = useQuery({ queryKey: ["team", "activity"], queryFn: teamApi.activity });
	if (activity.isError) return <ErrorState title="Activity Could Not Load" onRetry={() => void activity.refetch()} />;
	if (!activity.data) return <SkeletonRows count={4} />;
	const { entries } = activity.data;
	if (!entries.length) return <EmptyState title="Team Activity" description="What an admin does in a teammate's mailbox, and every deactivation, shows here with the admin who did it." icon={<ClockCounterClockwiseIcon size={20} />} />;
	return <RecordTable label="Team activity" rows={entries} rowKey={(row) => row.id} columns={[
		{ label: "Action", render: (row) => <><p>{row.action}</p>{row.message && <Link className="text-sm text-kumo-brand hover:underline" to={mailboxPath(row.mailbox, "open", row.message.id)}><bdi dir="auto">{row.message.subject}</bdi></Link>}</> },
		{ label: "Admin", render: (row) => <TeamAddress address={row.actorEmail} /> },
		{ label: "Mailbox", render: (row) => <TeamAddress address={row.mailbox} /> },
		{ label: "When", render: (row) => <Moment date={new Date(row.at)} /> },
	]} />;
}

export function loader({ params }: LoaderFunctionArgs) {
	return params.tab && !tabs.some((item) => item.value === params.tab)
		? data(null, { status: 404 })
		: null;
}

export default function Team() {
	const actor = useCurrentActor();
	const { tab } = useParams();
	const navigate = useNavigate();
	if (!tab) return <Navigate to="/team/people" replace />;
	if (!tabs.some((item) => item.value === tab)) return <MailPage title="Team"><NotFound /></MailPage>;
	return <MailPage title="Team" tabs={actor.data?.role === "ADMIN" ? tabs : undefined} active={tab} onTab={(next) => navigate(`/team/${next}`)}>
		<div className="mx-auto w-full max-w-5xl px-4 py-4 md:px-6">
			{actor.isPending ? <SkeletonRows count={4} /> : actor.isError ? <ErrorState title="Team Could Not Load" onRetry={() => void actor.refetch()} /> :
				actor.data.role !== "ADMIN" ? <EmptyState title="Admins Only" description="Team settings are available to mailbox admins." icon={<UsersIcon size={20} />} action={<Link to={mailboxPath(actor.data.mailbox)} className="text-sm font-medium text-kumo-brand hover:underline">Back to Inbox</Link>} /> :
				tab === "people" ? <People actorEmail={actor.data.email} /> : tab === "shared-mailboxes" ? <SharedMailboxes /> :
				tab === "company" ? <Company /> : tab === "ai-usage" ? <Usage /> : tab === "activity" ? <Activity /> : <Alerts />}
		</div>
	</MailPage>;
}
