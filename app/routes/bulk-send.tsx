import { Button, Input, Textarea } from "@cloudflare/kumo";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useParams } from "react-router";
import { ApiError } from "../../shared/api-request";
import { MailPage } from "~/components/global/MailPage";
import { Section } from "~/components/settings/SettingsFields";
import { useConfirm } from "~/components/ui/Confirm";
import { FilePicker } from "~/components/ui/FilePicker";
import { ErrorState } from "~/components/ui/ErrorState";
import { RecordTable } from "~/components/ui/RecordTable";
import { Select } from "~/components/ui/Select";
import { SkeletonRows } from "~/components/ui/SkeletonRows";
import { useAttachments } from "~/hooks/useAttachments";
import { bulkLimits, bulkTemplate, mergePreview, parseBulkCsv, previewBulkRows } from "~/lib/bulk-csv";
import { useMailbox } from "~/queries/mailboxes";
import { bulkSend, type BulkRequest } from "~/services/bulk-send";

export default function BulkSendRoute() {
	const { mailboxId = "" } = useParams();
	return <BulkSend key={mailboxId} mailboxId={mailboxId} />;
}

function BulkSend({ mailboxId }: { mailboxId: string }) {
	const mailbox = useMailbox(mailboxId);
	const ask = useConfirm();
	const storageKey = `mail-portal:bulk-operation:${encodeURIComponent(mailboxId)}`;
	const [operation, setOperation] = useState<{ id: string; at: number } | null>(null);
	const [job, setJob] = useState<string | null>(null);
	const [submission, setSubmission] = useState<BulkRequest | null>(null);
	const [csv, setCsv] = useState<ReturnType<typeof parseBulkCsv> | null>(null);
	const [csvName, setCsvName] = useState("");
	const [emailColumn, setEmailColumn] = useState("");
	const [subject, setSubject] = useState("");
	const [body, setBody] = useState("");
	const [error, setError] = useState("");
	const [loaded, setLoaded] = useState(false);
	const bodyEl = useRef<HTMLTextAreaElement>(null);
	const subjectEl = useRef<HTMLInputElement>(null);
	const target = useRef<"subject" | "body">("body");
	const files = useAttachments(mailboxId);
	useEffect(() => {
		const raw = sessionStorage.getItem(storageKey);
		if (raw) {
			try { setOperation(JSON.parse(raw)); } catch { sessionStorage.removeItem(storageKey); }
		}
		setLoaded(true);
	}, [storageKey]);

	const forget = () => { sessionStorage.removeItem(storageKey); setOperation(null); setSubmission(null); };
	const recovery = useQuery({
		queryKey: ["bulk-operation", mailboxId, operation?.id],
		queryFn: () => bulkSend.recover(mailboxId, operation!.id),
		enabled: Boolean(operation && !job && !submission),
		refetchInterval: (query) => query.state.data?.state === "reserved" || (query.state.error instanceof ApiError && query.state.error.status === 404) ? 3000 : false,
		retry: false,
	});
	useEffect(() => {
		if (recovery.data?.state === "admitted") setJob(recovery.data.jobId);
		if (recovery.error instanceof ApiError && [404, 410].includes(recovery.error.status) && operation) {
			if (recovery.error.status === 410 || Date.now() - operation.at > 10 * 60_000) {
				sessionStorage.removeItem(storageKey);
				setOperation(null);
			}
		}
	}, [recovery.data, recovery.error, operation, storageKey]);
	const progress = useQuery({
		queryKey: ["bulk-progress", mailboxId, job],
		queryFn: () => bulkSend.progress(mailboxId, job!),
		enabled: Boolean(job),
		refetchInterval: (query) => ["done", "failed", "cancelled"].includes(query.state.data?.status ?? "") ? false : 2000,
	});
	const submit = useMutation({ mutationFn: (data: BulkRequest) => bulkSend.submit(mailboxId, data), onSuccess: ({ jobId }) => setJob(jobId) });

	const rows = csv && emailColumn ? previewBulkRows(csv, emailColumn) : [];
	const goodRows = rows.filter((row) => !row.error);
	const blockedCount = rows.length - goodRows.length;
	const minutes = Math.max(1, Math.ceil(goodRows.length / 500 * 60));
	const headers = csv?.headers ?? [];
	const ts = bulkTemplate(subject, headers, emailColumn);
	const tb = bulkTemplate(body, headers, emailColumn);
	const isLocked = !loaded || Boolean(operation) || Boolean(job) || submit.isPending;
	const alerts = files.attachments.some((file) => file.status !== "ready");
	const ready = Boolean(goodRows.length && subject.trim() && body.trim() && !alerts);

	function addField(header: string) {
		const element = target.current === "subject" ? subjectEl.current : bodyEl.current;
		if (!element) return;
		const set = target.current === "subject" ? setSubject : setBody;
		const start = element.selectionStart ?? element.value.length;
		const end = element.selectionEnd ?? start;
		const token = `{{${header}}}`;
		set(element.value.slice(0, start) + token + element.value.slice(end));
		requestAnimationFrame(() => { element.focus(); element.setSelectionRange(start + token.length, start + token.length); });
	}

	function reviewSend() {
		if (!ready || isLocked) return;
		const data: BulkRequest = {
			operationId: crypto.randomUUID(), subject: ts.trim(), text: tb,
			recipients: goodRows.map((row) => row.recipient),
			attachmentUploadIds: files.attachments.flatMap((file) => file.uploadId ? [file.uploadId] : []),
		};
		if (new TextEncoder().encode(JSON.stringify(data)).byteLength > bulkLimits.bytes) {
			setError("Shorten the message or use a smaller CSV.");
			return;
		}
		ask({
			title: `Send ${goodRows.length} ${goodRows.length === 1 ? "Email" : "Emails"}?`,
			description: blockedCount ? `${blockedCount} ${blockedCount === 1 ? "entry will" : "entries will"} be skipped. Valid recipients each get their own email.` : "Each recipient gets their own email.",
			confirmLabel: "Send emails",
			action: async () => {
				const identity = { id: data.operationId, at: Date.now() };
				sessionStorage.setItem(storageKey, JSON.stringify(identity));
				setOperation(identity);
				setSubmission(data);
				await submit.mutateAsync(data);
			},
		});
	}

	function abandonReservation() {
		if (!operation) return;
		ask({
			title: "Edit This Batch?", description: "You can make changes if this batch is still waiting to be queued.", confirmLabel: "Edit batch",
			action: async () => {
				try {
					const result = await bulkSend.cancelReservation(mailboxId, operation.id);
					if (result.status === "admitted") { setJob(result.jobId); return; }
				} catch (error) {
					if (!(error instanceof ApiError && error.status === 404)) throw error;
				}
				forget();
				submit.reset();
			},
		});
	}

	const status = progress.data;
	const done = status && ["done", "failed", "cancelled"].includes(status.status);
	return <MailPage title="Bulk Send">
		<div className="mx-auto w-full max-w-4xl px-4 py-4 md:px-6">
			{mailbox.isError ? <ErrorState title="Mailbox Could Not Open" onRetry={() => void mailbox.refetch()} /> : mailbox.isPending ? <SkeletonRows count={4} /> : <>
				<p className="text-sm text-kumo-subtle">From <bdi dir="ltr" className="break-all font-medium text-kumo-default">{mailbox.data.email}</bdi></p>
				{job ? <Section heading="Sending Progress">
					{progress.isError ? <ErrorState title="Progress Could Not Load" onRetry={() => void progress.refetch()} /> : !status ? <SkeletonRows count={2} /> : <>
						<progress className="w-full accent-kumo-brand" aria-label="Recipients processed" max={status.total || 1} value={(status.enqueued ?? status.sent) + status.failed} />
						<p role="status" className="text-sm"><strong>{status.enqueued ?? status.sent} of {status.total}</strong> queued for delivery{status.failed > 0 && ` · ${status.failed} could not be queued`}</p>
						{status.errors?.map((row, i) => <p key={i} className="break-words text-sm text-kumo-danger"><bdi dir="ltr">{row.email}</bdi> {row.error}</p>)}
						{done && <div><Button variant="primary" onClick={() => { forget(); setJob(null); setCsv(null); setSubject(""); setBody(""); files.reset(); }}>Start another bulk send</Button></div>}
					</>}
				</Section> : operation && <Section heading="Check Sending Progress">
					{recovery.isFetching || submit.isPending ? <SkeletonRows count={2} /> : submission ? <>
						<p className="text-sm text-kumo-subtle">Check whether this batch was queued before starting another.</p>
						{submit.isError && <p role="alert" className="text-sm text-kumo-danger">{submit.error.message}</p>}
						<div className="flex flex-wrap gap-2"><Button variant="secondary" onClick={() => submit.mutate(submission)}>Retry this batch</Button><Button variant="ghost" onClick={abandonReservation}>Edit batch</Button></div>
					</> : <ErrorState title="Batch Is Still Being Checked" onRetry={() => void recovery.refetch()} />}
				</Section>}
				{!job && <fieldset disabled={isLocked} className="min-w-0">
					<Section heading="Recipients" description="Upload a CSV with one email address per recipient.">
						<FilePicker label={csv ? "Replace CSV" : "Choose CSV"} accept=".csv,text/csv" onFiles={async ([file]) => {
							try {
								if (file.size > bulkLimits.bytes) throw new Error("Choose a CSV smaller than 256 KB.");
								const next = parseBulkCsv(await file.text());
								setCsv(next);
								setCsvName(file.name);
								setEmailColumn(next.headers.find((header) => /^e.?mail( address)?$/i.test(header)) ?? "");
								setError("");
							} catch (cause) {
								setCsv(null);
								setError(cause instanceof Error ? cause.message : "Choose another CSV.");
							}
						}} />
						{csv && <p dir="auto" className="break-all text-sm text-kumo-default">{csvName}</p>}
						{error && <p className="text-sm text-kumo-danger" role="alert">{error}</p>}
						{csv && <Select label="Column with email addresses" value={emailColumn} options={headers.map((value) => ({ value, label: value }))} onChange={setEmailColumn} className="max-w-sm" />}
					</Section>
					{csv && emailColumn && <>
						<Section heading="Message">
							<Input name="subject" ref={subjectEl} value={subject} label="Subject" dir="auto" maxLength={bulkLimits.subject} onChange={(event) => setSubject(event.target.value)} onFocus={() => { target.current = "subject"; }} />
							<Textarea name="message" ref={bodyEl} label="Message" aria-label="Message" value={body} dir="auto" rows={6} maxLength={bulkLimits.body} onChange={(event) => setBody(event.target.value)} onFocus={() => { target.current = "body"; }} />
							<div className="flex flex-wrap items-center gap-1.5" aria-label="Personalize message">
								<span className="me-1 text-sm text-kumo-subtle">Insert a field</span>
								{headers.map((header) => <Button key={header} type="button" size="sm" variant="secondary" onClick={() => addField(header)}><bdi dir="auto" className="max-w-40 truncate">{header}</bdi></Button>)}
							</div>
							<FilePicker label="Add attachments" multiple onFiles={(picked) => void files.addFiles(picked)} />
							{files.attachments.map((file) => <div key={file.localId} className="flex min-w-0 flex-wrap items-center gap-2 text-sm"><bdi dir="auto" className="break-all">{file.filename}</bdi><span>{file.status === "uploading" ? "Uploading…" : file.status === "error" ? "Upload could not be confirmed." : file.error}</span>{file.status === "error" && file.file && <Button variant="secondary" size="sm" onClick={() => void files.retryAttachment(file.localId)}>Retry</Button>}<Button variant="ghost" size="sm" onClick={() => files.removeAttachment(file.localId)}>Remove</Button></div>)}
						</Section>
						<Section heading="Review">
							<p className="text-sm text-kumo-subtle">{goodRows.length} ready to send{blockedCount > 0 && ` · ${blockedCount} to skip`}</p>
							<RecordTable label="Personalized emails" rows={[...rows].sort((a, b) => Number(Boolean(b.error)) - Number(Boolean(a.error)))} rowKey={(row) => String(row.line)} pageSize={10} columns={[
								{ label: "Recipient", render: (row) => <bdi dir="ltr" className="break-all">{row.email || `CSV line ${row.line}`}</bdi> },
								{ label: "Preview", render: (row) => row.error ? <span className="text-kumo-danger">{row.error}</span> : <div className="grid gap-1"><strong dir="auto">{mergePreview(ts, row.recipient)}</strong><p dir="auto" className="whitespace-pre-wrap">{mergePreview(tb, row.recipient)}</p></div> },
							]} />
							{goodRows.length > 0 && <p className="text-sm text-kumo-subtle">At 500 emails per hour, allow about {minutes} {minutes === 1 ? "minute" : "minutes"} once sending starts.</p>}
							<Button variant="primary" className="w-full sm:w-auto sm:justify-self-start" disabled={!ready || isLocked} onClick={reviewSend}>Review and send</Button>
						</Section>
					</>}
				</fieldset>}
			</>}
		</div>
	</MailPage>;
}
