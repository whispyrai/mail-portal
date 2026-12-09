import { Button, Input, Switch, useKumoToastManager } from "@cloudflare/kumo";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";
import { Navigate, useNavigate, useParams, useSearchParams } from "react-router";
import type { AccountResponse, NotificationScope, Theme, UpdatePreferencesRequest } from "../../shared/account";
import { accountApi } from "../../shared/account-api";
import { MailPage } from "~/components/global/MailPage";
import MCPPanel from "~/components/MCPPanel";
import { PASSKEY_SETUP_OPEN_EVENT } from "~/components/PasskeySetupOffer";
import { SignatureSettingsCard } from "~/components/settings/SignatureSettingsCard";
import { fieldsFrom, Section, SubmitForm, TextFields } from "~/components/settings/SettingsFields";
import { PushNotificationsSection } from "~/components/settings/push-notifications/PushNotificationsSection";
import { useConfirm } from "~/components/ui/Confirm";
import { ErrorState } from "~/components/ui/ErrorState";
import { Moment } from "~/components/ui/Moment";
import { Select } from "~/components/ui/Select";
import { SkeletonRows } from "~/components/ui/SkeletonRows";
import { useForegroundMailAlerts } from "~/hooks/useForegroundMailAlerts";
import { setThemePreference } from "~/lib/theme";
import { useMailbox, useMailboxes, useUpdateMailbox } from "~/queries/mailboxes";
import { usePushHealth } from "~/queries/push";
import { accountKey, useAccount, useCurrentActor } from "~/queries/shell";
import { type VoiceCard, voiceFields, writingApi } from "~/queries/writing-settings";
import Rules from "./automations";

const settingsTabs = [
	{ value: "account", label: "Account" },
	{ value: "writing", label: "Writing" },
	{ value: "notifications", label: "Notifications" },
	{ value: "appearance", label: "Appearance" },
	{ value: "rules", label: "Rules" },
	{ value: "connections", label: "Connections" },
];

function useSavePreferences() {
	const cache = useQueryClient();
	return useMutation({
		mutationFn: (input: UpdatePreferencesRequest) => accountApi.updatePreferences(input),
		onSuccess: (preferences) => {
			cache.setQueryData<AccountResponse>(accountKey, (previous) => previous && ({ ...previous, preferences }));
			setThemePreference(preferences.theme);
		},
	});
}

function Account({ own, email }: { own: string; email: string }) {
	const account = useAccount();
	const box = useMailbox(own);
	const update = useUpdateMailbox();
	const cache = useQueryClient();
	const ask = useConfirm();
	const toast = useKumoToastManager();
	const [editing, setEditing] = useState<"name" | "password" | null>(null);
	const refresh = () => { void cache.invalidateQueries({ queryKey: accountKey }); };
	const name = box.data?.settings?.fromName;
	return <>
		<Section heading="Name">
			{box.isError ? <ErrorState title="Name Could Not Load" onRetry={() => void box.refetch()} /> : !box.data ? <SkeletonRows count={1} label="Loading your name" /> : editing === "name" ? <SubmitForm cancel={() => setEditing(null)} saved="Name saved" submit={async (data) => {
				await update.mutateAsync({ mailboxId: own, settings: { fromName: String(data.get("name")).trim() } });
				setEditing(null);
			}}><Input name="name" label="Name on your email" defaultValue={name} dir="auto" required maxLength={100} /></SubmitForm> :
				<div className="flex flex-wrap items-center justify-between gap-2"><div>{name && <p dir="auto" className="font-medium">{name}</p>}<p dir="ltr" className="break-all text-start text-sm text-kumo-subtle">{email}</p></div><Button variant="secondary" onClick={() => setEditing("name")}>Edit name</Button></div>}
		</Section>
		<Section heading="Password">
			{editing === "password" ? <SubmitForm label="Change password" cancel={() => setEditing(null)} saved="Password changed" submit={async (data) => {
				await accountApi.changePassword(String(data.get("current")), String(data.get("next")));
				refresh();
				setEditing(null);
			}}>
				<Input name="current" label="Current password" type="password" autoComplete="current-password" required />
				<Input name="next" label="New password" type="password" autoComplete="new-password" minLength={8} required />
			</SubmitForm> : <div><Button variant="secondary" onClick={() => setEditing("password")}>Change password</Button></div>}
		</Section>
		<Section heading="Passkeys" description="Sign in with your face, fingerprint, or device PIN.">
			{account.isError && <ErrorState title="Saved Passkeys Could Not Load" onRetry={() => void account.refetch()} />}
			{account.data?.passkeys.map(({ id, createdAt }) => <div key={id} className="flex items-center justify-between gap-2">
				<div className="text-sm">Added <Moment date={new Date(createdAt)} /></div>
				<Button variant="ghost" onClick={() => ask({ title: "Remove Passkey?", description: "You can still sign in with your password.", confirmLabel: "Remove", destructive: true, action: async () => { await accountApi.removePasskey(id); refresh(); toast.add({ title: "Passkey removed" }); } })}>Remove</Button>
			</div>)}
			<div><Button variant="secondary" onClick={() => window.dispatchEvent(new Event(PASSKEY_SETUP_OPEN_EVENT))}>Add passkey</Button></div>
		</Section>
		<Section heading="Devices">
			<div><Button variant="secondary" onClick={() => ask({ title: "Sign Out of Other Devices?", description: "You will stay signed in on this device.", confirmLabel: "Sign out", destructive: true, action: async () => { await accountApi.signOutOthers(); toast.add({ title: "Other devices signed out" }); } })}>Sign out of other devices</Button></div>
		</Section>
	</>;
}

function Appearance() {
	const account = useAccount();
	const save = useSavePreferences();
	const options = [
		["system", "System", "Follow your device’s appearance."],
		["light", "Light", "Use a light background."],
		["dark", "Dark", "Use a dark background."],
	] as const;
	if (account.isError) return <ErrorState title="Appearance Could Not Load" description="Your saved theme could not be opened." onRetry={() => void account.refetch()} />;
	if (!account.data) return <SkeletonRows count={3} />;
	return <Section heading="Theme">
		<fieldset disabled={save.isPending} className="grid gap-1">
			<legend className="sr-only">Theme</legend>
			{options.map(([value, name, description]) => <label key={value} className={`flex cursor-pointer items-start gap-3 rounded-md px-3 py-2 ${(save.isPending ? save.variables.theme : account.data.preferences.theme) === value ? "bg-kumo-tint" : ""}`}>
				<input className="mt-1 accent-kumo-brand" type="radio" name="theme" value={value} checked={(save.isPending ? save.variables.theme : account.data.preferences.theme) === value} onChange={() => save.mutate({ theme: value as Theme })} />
				<span className="grid gap-0.5"><span className="text-sm font-medium">{name}</span><span className="text-sm text-kumo-subtle">{description}</span></span>
			</label>)}
		</fieldset>
		{save.error && <p role="alert" className="text-sm text-kumo-danger">{save.error.message}</p>}
	</Section>;
}

const emptyCard: VoiceCard = { greeting: "", signOff: "", length: "", formality: "", language: "", phrases: "" };

function VoiceSample({ card }: { card: VoiceCard }) {
	const lines = [card.greeting, "Thanks for your email. I’ll take a look and get back to you.", card.signOff];
	return <div className="rounded-lg border border-kumo-line bg-kumo-recessed p-4">
		<h3 className="text-sm font-semibold">Sample Reply</h3>
		<div className="mt-2 grid gap-2 text-sm">{lines.map((line, index) => line && <p key={index} dir="auto" className="whitespace-pre-wrap">{line}</p>)}</div>
	</div>;
}

function EditVoice({ card, save, close }: { card: VoiceCard; save(card: VoiceCard): Promise<unknown>; close(): void }) {
	const [preview, setPreview] = useState(card);
	return <SubmitForm cancel={close} saved="Writing voice saved" submit={(form) => save(fieldsFrom(form, voiceFields))}>
		<TextFields fields={voiceFields} values={card} onEdit={(field, value) => setPreview((last) => ({ ...last, [field]: value }))} />
		<VoiceSample card={preview} />
	</SubmitForm>;
}

function Writing({ mailboxId }: { mailboxId: string }) {
	const key = ["writing", mailboxId, "voice"] as const;
	const voice = useQuery({ queryKey: key, queryFn: () => writingApi.voice(mailboxId), retry: false });
	const cache = useQueryClient();
	const [editing, setEditing] = useState(false);
	const data = voice.data;
	const ready = data?.state === "ready" ? data : null;
	const card = ready?.card ?? null;
	return <>
		<SignatureSettingsCard mailboxId={mailboxId} />
		<Section heading="Writing Voice" description="Choose how your AI drafts sound.">
			{voice.isPending ? <SkeletonRows count={3} /> : voice.isError ? <ErrorState title="Writing Voice Could Not Load" onRetry={() => void voice.refetch()} />
				: data?.state === "company" ? <p className="text-sm text-kumo-subtle">Drafts from this mailbox use the company’s writing voice.</p>
				: data && "message" in data ? <p className="text-sm text-ai">{data.message}</p>
				: <>{ready?.source === "settings" && <p className="text-sm text-kumo-subtle">
					Drafts use your writing settings and company notes. This voice isn’t learned from sent mail.
				</p>}
				{editing ? <EditVoice card={ready?.source === "settings" && !ready.edited ? emptyCard : card ?? emptyCard} close={() => setEditing(false)} save={async (edited) => {
					const next = await writingApi.updateVoice(mailboxId, edited);
					if ("message" in next) throw new Error(next.message);
					cache.setQueryData(key, next);
					setEditing(false);
				}} />
				: <><dl className="grid gap-3 sm:grid-cols-2">{voiceFields.map(([key, label]) => card?.[key] && <div key={key}><dt className="text-sm text-kumo-subtle">{label}</dt><dd dir="auto" className="whitespace-pre-wrap break-words text-sm">{card[key]}</dd></div>)}</dl>
					{card && (ready?.edited || ready?.source === "sent") && <VoiceSample card={card} />}
					<div><Button variant="secondary" onClick={() => setEditing(true)}>{ready?.edited || ready?.source === "sent" ? "Edit voice" : "Set writing voice"}</Button></div></>}</>}
		</Section>
	</>;
}

const scopes = [
	{ value: "all", label: "All mail" }, { value: "needs_reply", label: "Needs Reply only" }, { value: "off", label: "Off" },
] as const;

function NotificationDevice({ id, mailboxId, label, onScope }: { id: string; mailboxId: string; label: string; onScope(id: string, scope: NotificationScope): void }) {
	const key = ["notification-scope", mailboxId, id] as const;
	const cache = useQueryClient();
	const scope = useQuery({ queryKey: key, queryFn: () => accountApi.notificationScope(mailboxId, id) });
	const save = useMutation({ mutationFn: (value: NotificationScope) => accountApi.setNotificationScope(mailboxId, id, value), onSuccess: (next) => cache.setQueryData(key, next) });
	const value = scope.data?.scope;
	useEffect(() => { if (value) onScope(id, value); }, [id, value, onScope]);
	if (scope.isError) return <ErrorState title="Device Settings Could Not Load" onRetry={() => void scope.refetch()} />;
	if (!value) return <SkeletonRows count={1} />;
	return <div className="max-w-sm">
		<Select label={label} options={[...scopes]} value={value} onChange={(next) => save.mutate(next)} disabled={save.isPending} />
		{save.error && <p className="mt-1 text-sm text-kumo-danger" role="alert">{save.error.message}</p>}
	</div>;
}

function Notifications({ mailboxId, email }: { mailboxId: string; email: string }) {
	const health = usePushHealth(mailboxId, email);
	const foreground = useForegroundMailAlerts(email);
	const account = useAccount();
	const save = useSavePreferences();
	const [modes, setModes] = useState<Record<string, NotificationScope>>({});
	const quiet = account.data?.preferences.quietHours;
	const active = health.data?.devices.some((device) => modes[device.id] && modes[device.id] !== "off");
	const onScope = useCallback((id: string, mode: NotificationScope) => {
		setModes((current) => current[id] === mode ? current : { ...current, [id]: mode });
	}, []);
	const navigate = useNavigate();
	return <>
		<Section heading="In-App Alerts" description={foreground.enabled ? "New mail shows an alert while Mail is open on this device." : "Turn on alerts for new mail while Mail is open on this device."}>
			<Switch label="Show in-app alerts" checked={foreground.enabled} onCheckedChange={foreground.setEnabled} />
		</Section>
		{health.data?.devices.length ? <Section heading="Mail on Each Device">
			{health.data.devices.map((device) => <NotificationDevice key={device.id} id={device.id} mailboxId={mailboxId} label={device.label} onScope={onScope} />)}
		</Section> : null}
		{active && <Section heading="Quiet Hours" description="Pause notifications during these hours.">
			<SubmitForm saved="Quiet hours saved" submit={(data) => save.mutateAsync({ quietHours: {
				start: String(data.get("start")), end: String(data.get("end")),
				timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
			} })}>
				<div className="grid gap-3 sm:grid-cols-2">
					<Input name="start" label="Start time" type="time" required defaultValue={quiet?.start ?? "22:00"} />
					<Input name="end" label="End time" type="time" required defaultValue={quiet?.end ?? "08:00"} />
				</div>
			</SubmitForm>
			{quiet && <div><Button variant="ghost" disabled={save.isPending} onClick={() => save.mutate({ quietHours: null })}>Clear quiet hours</Button></div>}
		</Section>}
		<PushNotificationsSection mailboxId={mailboxId} onAccessRevoked={() => navigate("/inbox", { replace: true })} />
	</>;
}

export default function Settings() {
	const { tab } = useParams();
	const [params, setParams] = useSearchParams();
	const navigate = useNavigate();
	const actor = useCurrentActor();
	const boxes = useMailboxes();
	const tabs = settingsTabs.filter((tab) => tab.value !== "connections" || actor.data?.role === "ADMIN");
	const mailboxId = params.get("mailbox") ?? actor.data?.mailbox;
	if (!tab) return <Navigate to="/settings/account" replace />;
	if (!tabs.some((item) => item.value === tab) && actor.isSuccess) return <Navigate to="/settings/account" replace />;
	const picker = ["writing", "notifications", "rules"].includes(tab);
	return <MailPage title="Settings" tabs={tabs} active={tab} onTab={(next) => navigate(`/settings/${next}`)}>
		{actor.isError ? <ErrorState title="Settings Could Not Load" onRetry={() => void actor.refetch()} /> : !actor.data || !mailboxId ? <SkeletonRows count={5} /> : <>
			<div className={tab === "rules" ? "flex h-full min-h-0 flex-col" : "mx-auto w-full max-w-3xl px-4 py-4 md:px-6"}>
				{picker && boxes.data && boxes.data.length > 1 && <div className={tab === "rules" ? "shrink-0 px-4 py-3 md:px-6" : "mb-4"}><Select label="Mailbox" className="max-w-sm" options={boxes.data.map((box) => ({ value: box.id, label: box.email }))} value={mailboxId} onChange={(value) => { const next = new URLSearchParams(params); next.set("mailbox", value); setParams(next); }} /></div>}
				{tab === "rules" && <div className="min-h-0 flex-1"><Rules key={mailboxId} mailboxId={mailboxId} /></div>}
				{tab === "account" && <Account own={actor.data.mailbox} email={actor.data.email} />}
				{tab === "appearance" && <Appearance />}
				{tab === "writing" && <Writing key={mailboxId} mailboxId={mailboxId} />}
				{tab === "notifications" && <Notifications key={mailboxId} mailboxId={mailboxId} email={actor.data.email} />}
				{tab === "connections" && actor.data.role === "ADMIN" && <MCPPanel />}
			</div>
		</>}
	</MailPage>;
}
