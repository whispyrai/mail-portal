import { Button, buttonVariants, Dialog, DropdownMenu, Input, Meter, useKumoToastManager } from "@cloudflare/kumo";
import { BellIcon, DotsThreeIcon, UsersIcon } from "@phosphor-icons/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link, useNavigate, useParams, useSearchParams, type LoaderFunctionArgs } from "react-router";
import { COMPANY_NOTE_FIELDS } from "../../shared/company-notes";
import { teamApi } from "../../shared/team-api";
import type { AdminAlert } from "../../shared/admin-alerts";
import type { Person, PersonRole, TeamActivity } from "../../shared/team";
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
import { listPath, messagePath } from "~/lib/mail-path";
import { useCurrentActor } from "~/queries/shell";
import { teamSettings } from "~/queries/team-settings";
import { BidiText } from "~/components/ui/BidiText";

import { AdminQuizzes } from "~/components/quizzes/AdminQuizzes";
import { useBrand } from "~/hooks/useBrand";
import { quizFeatureOn } from "../../workers/lib/features";
import { Hint } from "~/components/ui/Hint";

export function loader({ params, context }: LoaderFunctionArgs) {
	if (params.quizId && params.tab !== "quizzes") throw new Response(null, { status: 404 });
	if (params.tab === "quizzes") {
		if (!quizFeatureOn(context.cloudflare.env)) throw new Response(null, { status: 404 });
		if (context.session?.role !== "ADMIN") throw new Response(null, { status: 403 });
	}
	return null;
}

const tabs = [{ value: "people", label: "People" }, { value: "company-notes", label: "Company Notes" }, { value: "health", label: "Health" }];

const peopleKey = ["team", "people"] as const;
const boxesKey = ["team", "mailboxes"] as const;

function TeamAddress({ address, className = "" }: { address: string; className?: string }) {
	return <Hint content={address}><bdi dir="ltr" tabIndex={0} className={`inline-block max-w-full truncate align-bottom ${className}`}>{address}</bdi></Hint>;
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
	const [add, setAdd] = useState(false);
	const [password, setPassword] = useState<Person | null>(null);
	const refresh = () => {
		void cache.invalidateQueries({ queryKey: peopleKey });
		void cache.invalidateQueries({ queryKey: ["team", "activity"] });
		void cache.invalidateQueries({ queryKey: ["mailboxes"] });
	};
	const rows = people.data?.people ?? [];
	// The sidebar records the visit when the mailbox opens, however the admin got there.
	const openMail = (row: Person) => navigate(listPath("inbox", row.mailboxAddress));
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
	const openButton = (row: Person) => <Button variant="ghost" size="sm" onClick={() => openMail(row)}>Open mail</Button>;
	const columns: { label: string; width?: string; render(row: Person): ReactNode }[] = [
		{ label: "Teammate", render: (row) => <div className="flex min-w-0 items-center gap-2.5"><Initials name={row.name || row.email} /><span className="min-w-0 flex-1">{row.name && (row.email === actorEmail
			? <BidiText as="span" text={row.name} className="block truncate font-medium" />
			// A teammate's name opens their mailbox, like Open mail.
			: <Link to={listPath("inbox", row.mailboxAddress)} className="block truncate rounded-sm font-medium hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring"><BidiText text={row.name} /></Link>)}<TeamAddress address={row.email} className="block text-start text-xs text-kumo-subtle" /></span></div> },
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
			<p className="min-h-5 text-sm text-kumo-subtle">{people.data && `${rows.length} ${rows.length === 1 ? "teammate" : "teammates"}`}</p>

			<Button variant="primary" onClick={() => setAdd(true)} className="w-full sm:ms-auto sm:w-auto">Add teammate</Button>
		</div>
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
			<p className="mb-3 text-sm text-kumo-subtle">{password.name ? <BidiText text={password.name} /> : <TeamAddress address={password.email} />}</p>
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
	if (!query.data) return <SkeletonRows lines count={3} />;
	return <Section heading={`Members of ${address}`}>
		{available.length > 0 && <div><Button variant="secondary" onClick={() => { setMember(available[0].id); setAdding(true); }}>Add member</Button></div>}
		<RecordTable label="Mailbox members" rows={members} rowKey={(row) => row.id} columns={[
			{ label: "Teammate", render: (row) => <TeamAddress address={row.email} /> },
			{ label: "Status", render: (row) => row.isActive ? "Active" : <><p>Deactivated</p><p className="text-xs text-kumo-subtle">Signed out · Notifications off</p></> },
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
		<Section heading="Shared Mailboxes" description="One address teammates read and reply from together.">
			{boxes.isPending ? <SkeletonRows lines count={3} /> : boxes.isError ? <ErrorState title="Shared Mailboxes Could Not Load" onRetry={() => void boxes.refetch()} /> :
				<RecordTable label="Shared mailboxes" rows={rows} rowKey={(row) => row.id} columns={[
					{ label: "Address", render: (row) => <TeamAddress address={row.address} /> },
					{ label: "Members", render: (row) => row.memberCount },
					{ label: "Actions", render: (row) => <Button variant="ghost" size="sm" aria-expanded={selected === row.id} onClick={() => setSelected(selected === row.id ? "" : row.id)}>{selected === row.id ? "Hide members" : "View members"}</Button> },
				]} />}
			<div><Button variant="secondary" onClick={() => setCreate(true)}>Add shared mailbox</Button></div>
		</Section>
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

function Company() {
	const key = ["team", "company"] as const;
	const query = useQuery({ queryKey: key, queryFn: teamSettings.company });
	const cache = useQueryClient();
	// A draft's "Edit company notes" arrives with the editor open.
	const [params, setParams] = useSearchParams();
	const [edit, setEditing] = useState(params.get("edit") === "1");
	const setEdit = (open: boolean) => {
		setEditing(open);
		if (!open && params.has("edit")) setParams({}, { replace: true });
	};
	if (query.isError) return <ErrorState title="Company Notes Could Not Load" onRetry={() => void query.refetch()} />;
	if (!query.data) return <SkeletonRows lines count={5} />;
	const { notes } = query.data;
	return <Section heading="Company Notes" description="Guide what AI drafts say about your company.">
		{edit ? <AdminDialog title="Edit Company Notes"><SubmitForm label="Save" stickyActions cancel={() => setEdit(false)} saved="Company notes saved" submit={async (data) => {
			cache.setQueryData(key, await teamSettings.saveCompany({ ...fieldsFrom(data, COMPANY_NOTE_FIELDS) }));
			setEdit(false);
		}}><TextFields fields={COMPANY_NOTE_FIELDS} values={notes} /></SubmitForm></AdminDialog> :
			<><dl className="grid gap-4">{COMPANY_NOTE_FIELDS.map(([name, label]) => notes[name] && <div key={name}><dt className="text-sm font-semibold">{label}</dt><BidiText as="dd" block text={notes[name]} className="mt-1 break-words text-sm text-kumo-strong" /></div>)}</dl>
				<div><Button variant="secondary" onClick={() => setEdit(true)}>Edit company notes</Button></div></>}
	</Section>;
}

const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const day = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });

function Spend() {
	const query = useQuery({ queryKey: ["team", "usage"], queryFn: teamSettings.usage });
	if (query.isError) return <ErrorState title="AI Spend Could Not Load" onRetry={() => void query.refetch()} />;
	if (!query.data) return <SkeletonRows lines count={2} />;
	const { month, spentUsd, budgetUsd, projectedUsd, paused } = query.data;
	const start = new Date(`${month}-01T00:00:00Z`);
	const end = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 0));
	const today = new Date(Math.min(Date.now(), end.getTime()));
	return <Section heading="AI Spend" description={day.formatRange(start, today)}>
		<Meter label="Spent of the monthly budget" customValue={`${money.format(spentUsd)} of ${money.format(budgetUsd)}`} value={Math.min(spentUsd, budgetUsd)} max={budgetUsd} />
		<p className="text-sm text-kumo-subtle">{paused ? `AI is paused until ${day.format(new Date(end.getTime() + 86_400_000))}, when the next month’s budget starts.` : `About ${money.format(projectedUsd)} by ${day.format(end)} at this pace.`}</p>
	</Section>;
}

type HealthRow = { id: string; at: string; alert?: AdminAlert; activity?: TeamActivity };

/** Open alerts first, since they need an admin, then what admins did, newest first. */
function Events() {
	const alerts = useQuery({ queryKey: ["team", "alerts", "open"], queryFn: () => teamApi.alerts() });
	const activity = useQuery({ queryKey: ["team", "activity"], queryFn: teamApi.activity });
	const cache = useQueryClient();
	const ask = useConfirm();
	const toast = useKumoToastManager();
	const heading = "Alerts and Activity";
	if (alerts.isError || activity.isError) return <Section heading={heading}><ErrorState title="Alerts and Activity Could Not Load" onRetry={() => { void alerts.refetch(); void activity.refetch(); }} /></Section>;
	if (!alerts.data || !activity.data) return <Section heading={heading}><SkeletonRows lines count={4} /></Section>;
	const rows: HealthRow[] = [
		...alerts.data.alerts.map((alert) => ({ id: alert.id, at: alert.lastSeenAt, alert })),
		...activity.data.entries.map((entry) => ({ id: entry.id, at: entry.at, activity: entry })),
	];
	const resolve = (alert: AdminAlert) => ask({
		title: "Resolve Alert?", confirmLabel: "Resolve", action: async () => {
			await teamApi.resolveAlert(alert.id);
			void cache.invalidateQueries({ queryKey: ["team", "alerts"] });
			toast.add({ title: "Alert resolved" });
		},
	});
	return <Section heading={heading} description="Mail delivery and AI alerts, and what admins do in teammates’ mailboxes.">
		{!rows.length ? <EmptyState title="All Clear" icon={<BellIcon size={20} />} /> :
			<RecordTable label="Alerts and activity" rows={rows} rowKey={(row) => row.id} columns={[
				{ label: "What happened", render: ({ alert, activity }) => alert
					? <><BidiText as="p" text={alert.title} className="font-semibold" /><BidiText as="p" text={`${alert.detail}${alert.occurrences > 1 ? ` · Seen ${alert.occurrences} times` : ""}`} className="mt-1 text-sm text-kumo-subtle" /></>
					: activity && <><p>{activity.action}</p>{activity.message && <Link className="text-sm text-kumo-brand hover:underline" to={messagePath(activity.mailbox, activity.message.id)}><BidiText text={activity.message.subject} /></Link>}{activity.conversations && <p className="text-sm text-kumo-subtle">{activity.conversations} conversations</p>}</> },
				{ label: "Who", width: "w-[28%]", render: ({ activity }) => activity && <><TeamAddress address={activity.actorEmail} className="block" /><span className="block text-xs text-kumo-subtle">in <TeamAddress address={activity.mailbox} /></span></> },
				{ label: "When", width: "w-[18%]", render: (row) => <Moment date={new Date(row.at)} /> },
				...(alerts.data.alerts.length ? [{ label: "Actions", width: "w-28", render: ({ alert }: HealthRow) => alert && <Button variant="ghost" size="sm" onClick={() => resolve(alert)}>Resolve</Button> }] : []),
			]} />}
	</Section>;
}

export default function Team() {
	const actor = useCurrentActor();
	const { tab, quizId, personId } = useParams();
	const { quizEnabled } = useBrand();
	const navigate = useNavigate();
	return <MailPage title="Team" tabs={actor.data?.role === "ADMIN" ? (quizEnabled ? [...tabs, { value: "quizzes", label: "Quizzes" }] : tabs) : undefined} active={tab} onTab={(next) => navigate(`/team/${next}`)}>
		<div className="mx-auto w-full max-w-5xl px-4 py-4 md:px-6">
			{actor.isPending ? <SkeletonRows lines count={4} /> : actor.isError ? <ErrorState title="Team Could Not Load" onRetry={() => void actor.refetch()} /> :
				actor.data.role !== "ADMIN" ? <EmptyState title="Admins Only" description="Team settings are available to mailbox admins." icon={<UsersIcon size={20} />} action={<Link to="/inbox" className={buttonVariants({ variant: "secondary" })}>Back to Inbox</Link>} /> :
				tab === "people" ? <><People actorEmail={actor.data.email} /><SharedMailboxes /></> :
				tab === "company-notes" ? <Company /> : tab === "quizzes" && quizEnabled ? <AdminQuizzes quizId={quizId} personId={personId} /> : <><Spend /><Events /></>}
		</div>
	</MailPage>;
}
