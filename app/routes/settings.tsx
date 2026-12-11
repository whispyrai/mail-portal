import { Button, ClipboardText, Input, useKumoToastManager } from "@cloudflare/kumo";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { redirect, useLoaderData, useNavigate, useParams, useSearchParams, type LoaderFunctionArgs } from "react-router";
import { displaySignatureName } from "../../shared/mailbox-signature-settings";
import { accountApi } from "../../shared/account-api";
import { MailPage } from "~/components/global/MailPage";
import { PASSKEY_SETUP_OPEN_EVENT } from "~/components/PasskeySetupOffer";
import { SignatureSettingsCard } from "~/components/settings/SignatureSettingsCard";
import { Section, SubmitForm } from "~/components/settings/SettingsFields";
import { PushNotificationsSection } from "~/components/settings/push-notifications/PushNotificationsSection";
import { useConfirm } from "~/components/ui/Confirm";
import { ErrorState } from "~/components/ui/ErrorState";
import { Moment } from "~/components/ui/Moment";
import { Select } from "~/components/ui/Select";
import { SkeletonRows } from "~/components/ui/SkeletonRows";
import { useMailbox, useMailboxes, useUpdateMailbox } from "~/queries/mailboxes";
import { Address } from "~/components/ui/Address";
import { accountKey, useAccount, useCurrentActor } from "~/queries/shell";
import Rules from "./automations";

const tabs = [
	{ value: "you", label: "You" },
	{ value: "notifications", label: "Notifications" },
	{ value: "rules", label: "Rules" },
];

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

function Connections() {
	const { mcpUrl } = useLoaderData<typeof loader>();
	return <Section heading="Connect an AI Assistant" description="Add this address to Claude or another assistant that supports MCP. It can read and search mail and leave drafts for you to review. Sending stays here.">
		<ClipboardText className="max-w-xl" text={mcpUrl} />
	</Section>;
}

// Any other tab, the old Account, Writing, Appearance and Connections included, lands on You.
export function loader({ params, request }: LoaderFunctionArgs) {
	const url = new URL(request.url);
	if (params.tab && !tabs.some((item) => item.value === params.tab)) throw redirect(`/settings/you${url.search}`);
	return { mcpUrl: `${url.origin}/mcp` };
}

export default function Settings() {
	const { tab = "you" } = useParams();
	const [params, setParams] = useSearchParams();
	const navigate = useNavigate();
	const actor = useCurrentActor();
	const boxes = useMailboxes();
	const mailboxId = params.get("mailbox") ?? actor.data?.mailbox;
	const picker = mailboxId && boxes.data && boxes.data.length > 1 && <Select label="Mailbox" className="max-w-sm" options={boxes.data.map((box) => ({ value: box.id, label: box.email }))} value={mailboxId} onChange={(value) => { const next = new URLSearchParams(params); next.set("mailbox", value); setParams(next); }} />;
	return <MailPage title="Settings" tabs={tabs} active={tab} onTab={(next) => navigate(`/settings/${next}`)}>
		{actor.isError ? <ErrorState title="Settings Could Not Load" onRetry={() => void actor.refetch()} /> : !actor.data || !mailboxId ? <SkeletonRows count={5} /> : <>
			{/* Rules brings its own edge padding, so every tab's content starts at the same left edge. */}
			<div className={`mx-auto w-full max-w-3xl py-4 ${tab === "rules" ? "flex h-full min-h-0 flex-col" : "px-4 md:px-6"}`}>
				{tab === "rules" && <>
					{picker && <div className="shrink-0 px-4 sm:px-6">{picker}</div>}
					<div className="min-h-0 flex-1"><Rules key={mailboxId} mailboxId={mailboxId} /></div>
				</>}
				{tab === "you" && <>
					<Account own={actor.data.mailbox} email={actor.data.email} signedInAs={actor.data.name} />
					{picker && <div className="pt-5">{picker}</div>}
					<SignatureSettingsCard key={mailboxId} mailboxId={mailboxId} />
					{actor.data.role === "ADMIN" && <Connections />}
				</>}
				{tab === "notifications" && <PushNotificationsSection mailboxId={actor.data.mailbox} email={actor.data.email} />}
			</div>
		</>}
	</MailPage>;
}
