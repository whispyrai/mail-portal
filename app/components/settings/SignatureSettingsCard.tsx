import { Button, Input, Textarea } from "@cloudflare/kumo";
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { apiRequest, mailboxPath } from "../../../shared/api-request.ts";
import { MAILBOX_SIGNATURE_LIMITS, type MailboxSignature } from "../../../shared/mailbox-signature-settings.ts";
import { useMailboxSignatureSettings, useUpdateMailboxSignature } from "../../queries/mailbox-signature-settings.ts";
import { Section, SubmitForm } from "./SettingsFields";
import { ErrorState } from "../ui/ErrorState";
import { SkeletonRows } from "../ui/SkeletonRows";

function SignOff({ signature }: { signature: MailboxSignature }) {
	return <div className="space-y-2 rounded-md border border-kumo-line bg-kumo-recessed px-3 py-2 text-sm">
		<p dir="auto" className="whitespace-pre-wrap break-words">{signature.text}</p>
		{signature.logo && <img width={48} height={48} src={signature.logo.url} alt={signature.logo.alt} />}
	</div>;
}

export function SignatureSettingsCard({ mailboxId }: { mailboxId: string }) {
	const query = useMailboxSignatureSettings(mailboxId);
	const update = useUpdateMailboxSignature();
	const [editing, setEditing] = useState(false);
	return <>
	<GreetingSetting mailboxId={mailboxId} />
	<Section heading="Sign-Off" description="Added to emails from this mailbox, including replies drafted by AI.">
		{query.isError ? <ErrorState title="Sign-off Could Not Load" onRetry={() => void query.refetch()} /> : !query.data ? <SkeletonRows count={2} /> : editing ? <>
			<SubmitForm cancel={() => setEditing(false)} saved="Sign-off saved" submit={async (form) => {
				await update.mutateAsync({ mailboxId, signature: { enabled: true, text: String(form.get("signature")).trim() } });
				setEditing(false);
			}}>
				<Textarea name="signature" label="Sign-off" dir="auto" defaultValue={query.data.signature.text} rows={5} maxLength={MAILBOX_SIGNATURE_LIMITS.textCharacters} />
				<p className="text-sm text-kumo-subtle">Leave this blank to use your suggested sign-off.</p>
			</SubmitForm>
		</> : <>
			<SignOff signature={query.data.signature} />
			{query.data.canManage ? <div><Button variant="secondary" onClick={() => setEditing(true)}>Edit sign-off</Button></div> :
				<p className="text-sm text-kumo-subtle">An administrator can edit this shared sign-off.</p>}
		</>}
	</Section></>;
}


function GreetingSetting({ mailboxId }: { mailboxId: string }) {
	type Greeting = { greeting: string; canManage: boolean };
	const key = ["mailbox-greeting", mailboxId];
	const path = `${mailboxPath(mailboxId)}/ai/greeting`;
	const cache = useQueryClient();
	const query = useQuery({ queryKey: key, queryFn: () => apiRequest<Greeting>("GET", path), retry: false });
	const [editing, setEditing] = useState(false);
	return <Section heading="Draft Greeting" description="The opening your AI replies use when it fits the conversation.">
		{query.isError ? <ErrorState title="Greeting Could Not Load" onRetry={() => void query.refetch()} /> :
			!query.data ? <SkeletonRows count={1} /> : editing ?
				<SubmitForm cancel={() => setEditing(false)} saved="Greeting saved" submit={async (form) => {
					const next = await apiRequest<Greeting>("PUT", path, { greeting: String(form.get("greeting")).trim() });
					cache.setQueryData(key, next);
					setEditing(false);
				}}>
					<Input name="greeting" label="Greeting" dir="auto" defaultValue={query.data.greeting} placeholder="Hi" maxLength={80} />
					<p className="text-sm text-kumo-subtle">Leave this blank to follow your sent replies.</p>
				</SubmitForm> : <>
					<p dir="auto" className="text-sm">{query.data.greeting || "Follow sent replies"}</p>
					{query.data.canManage && <div><Button variant="secondary" onClick={() => setEditing(true)}>Edit greeting</Button></div>}
				</>}
	</Section>;
}
