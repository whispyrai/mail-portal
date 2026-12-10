import { Button, Input, useKumoToastManager } from "@cloudflare/kumo";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link, Navigate, useNavigate, useParams, useSearchParams } from "react-router";
import { displaySignatureName } from "../../shared/mailbox-signature-settings";
import type { AccountResponse, Theme, UpdatePreferencesRequest } from "../../shared/account";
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
import { setThemePreference } from "~/lib/theme";
import { writingVoiceSample } from "~/lib/writing-voice-sample";
import { useMailbox, useMailboxes, useUpdateMailbox } from "~/queries/mailboxes";
import { Address } from "~/components/ui/Address";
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

function Account({ own, email, signedInAs }: { own: string; email: string; signedInAs?: string | null }) {
	const account = useAccount();
	const box = useMailbox(own);
	const update = useUpdateMailbox();
	const cache = useQueryClient();
	const ask = useConfirm();
	const toast = useKumoToastManager();
	const [editing, setEditing] = useState<"name" | "password" | null>(null);
	const refresh = () => { void cache.invalidateQueries({ queryKey: accountKey }); };
	const name = box.data?.settings?.fromName ?? signedInAs;
	return <>
		<Section heading="Name">
			{box.isError ? <ErrorState title="Name Could Not Load" onRetry={() => void box.refetch()} /> : !box.data && !name ? <SkeletonRows count={1} label="Loading your name" /> : editing === "name" ? <SubmitForm cancel={() => setEditing(null)} saved="Name saved" submit={async (data) => {
				await update.mutateAsync({ mailboxId: own, settings: { fromName: String(data.get("name")).trim() } });
				void cache.invalidateQueries({ queryKey: ["mailbox-signature-settings", own] });
				setEditing(null);
			}}><Input name="name" label="Name on your email" defaultValue={name ? displaySignatureName(name) : ""} dir="auto" required maxLength={100} /></SubmitForm> :
				<div className="flex flex-wrap items-center justify-between gap-2"><div className="min-w-0">{name && <p dir="auto" className="font-medium">{name}</p>}<p className="text-start text-sm text-kumo-subtle"><Address address={email} /></p></div><Button variant="secondary" onClick={() => setEditing("name")}>Edit name</Button></div>}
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
	// The choices are known before the saved one arrives: they show at once, and the saved one ticks when it lands.
	const chosen = save.isPending ? save.variables.theme : account.data?.preferences.theme;
	return <Section heading="Theme">
		<fieldset disabled={save.isPending || !account.data} className="grid gap-1">
			<legend className="sr-only">Theme</legend>
			{options.map(([value, name, description]) => <label key={value} className={`flex cursor-pointer items-start gap-3 rounded-md px-3 py-2 ${chosen === value ? "bg-kumo-tint" : ""}`}>
				<input className="mt-1 accent-kumo-brand" type="radio" name="theme" value={value} checked={chosen === value} onChange={() => save.mutate({ theme: value as Theme })} />
				<span className="grid gap-0.5"><span className="text-sm font-medium">{name}</span><span className="text-sm text-kumo-subtle">{description}</span></span>
			</label>)}
		</fieldset>
		{save.error && <p role="alert" className="text-sm text-kumo-danger">{save.error.message}</p>}
	</Section>;
}

const emptyCard: VoiceCard = { greeting: "", length: "", formality: "", language: "", phrases: "" };

function VoiceSample({ card }: { card: VoiceCard }) {
	const lines = writingVoiceSample(card);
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
	const actor = useCurrentActor();
	return <>
		<SignatureSettingsCard mailboxId={mailboxId} />
		<Section heading="Writing Voice" description="Choose how your AI drafts sound.">
			{actor.data?.role === "ADMIN" && <Link to="/team/company" className="text-sm text-kumo-brand hover:underline">Company notes</Link>}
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

export default function Settings() {
	const { tab = "account" } = useParams();
	const [params, setParams] = useSearchParams();
	const navigate = useNavigate();
	const actor = useCurrentActor();
	const boxes = useMailboxes();
	const tabs = settingsTabs.filter((tab) => tab.value !== "connections" || actor.data?.role === "ADMIN");
	const mailboxId = params.get("mailbox") ?? actor.data?.mailbox;
	if (!tabs.some((item) => item.value === tab) && actor.isSuccess) return <Navigate to="/settings/account" replace />;
	const picker = ["writing", "rules"].includes(tab);
	return <MailPage title="Settings" tabs={tabs} active={tab} onTab={(next) => navigate(`/settings/${next}`)}>
		{actor.isError ? <ErrorState title="Settings Could Not Load" onRetry={() => void actor.refetch()} /> : !actor.data || !mailboxId ? <SkeletonRows count={5} /> : <>
			{/* Rules brings its own edge padding, so every tab's content starts at the same left edge. */}
			<div className={`mx-auto w-full max-w-3xl py-4 ${tab === "rules" ? "flex h-full min-h-0 flex-col" : "px-4 md:px-6"}`}>
				{picker && boxes.data && boxes.data.length > 1 && <div className={tab === "rules" ? "shrink-0 px-4 sm:px-6" : "mb-4"}><Select label="Mailbox" className="max-w-sm" options={boxes.data.map((box) => ({ value: box.id, label: box.email }))} value={mailboxId} onChange={(value) => { const next = new URLSearchParams(params); next.set("mailbox", value); setParams(next); }} /></div>}
				{tab === "rules" && <div className="min-h-0 flex-1"><Rules key={mailboxId} mailboxId={mailboxId} /></div>}
				{tab === "account" && <Account own={actor.data.mailbox} email={actor.data.email} signedInAs={actor.data.name} />}
				{tab === "appearance" && <Appearance />}
				{tab === "writing" && <Writing key={mailboxId} mailboxId={mailboxId} />}
				{tab === "notifications" && <PushNotificationsSection mailboxId={actor.data.mailbox} email={actor.data.email} />}
				{tab === "connections" && actor.data.role === "ADMIN" && <MCPPanel />}
			</div>
		</>}
	</MailPage>;
}
