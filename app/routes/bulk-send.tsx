import { Button, Input, Pagination, Textarea, Tooltip } from "@cloudflare/kumo";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router";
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
import { bulkLimits, bulkTemplate, mergePreview, parseBulkCsv, parseBulkCsvFile, previewBulkRows } from "~/lib/bulk-csv";
import { bulkDraftKey, emptyBulkText, readBulkDraftText, savedBulkCsv, storeBulkCsv, writeBulkDraftText, type BulkDraftText } from "~/lib/bulk-draft-storage";
import { mailboxPath } from "~/lib/mail-path";
import { useMailbox } from "~/queries/mailboxes";
import { useCurrentActor } from "~/queries/shell";
import { bulkSend, type BulkRequest } from "~/services/bulk-send";

export default function BulkSendRoute() {
	const { mailboxId = "" } = useParams();
	const actor = useCurrentActor();
	if (actor.isError) return <MailPage title="Bulk Send"><ErrorState title="Account Could Not Load" onRetry={() => void actor.refetch()} /></MailPage>;
	if (!actor.data) return <MailPage title="Bulk Send"><SkeletonRows count={4} /></MailPage>;
	return <BulkSend key={JSON.stringify([actor.data.email, mailboxId])} mailboxId={mailboxId} actor={actor.data.email} />;
}

type BatchDraft = BulkDraftText & { csv: ReturnType<typeof parseBulkCsv> | null };
const emptyBatch: BatchDraft = { ...emptyBulkText, csv: null };

function BulkSend({ mailboxId, actor }: { mailboxId: string; actor: string }) {
	const mailbox = useMailbox(mailboxId);
	const ask = useConfirm();
	const storageKey = `mail-portal:bulk-operation:${encodeURIComponent(mailboxId)}`;
	const [operation, setOperation] = useState<{ id: string; at: number } | null>(null);
	const [params, setParams] = useSearchParams();
	const job = params.get("job");
	const page = Math.max(1, Number(params.get("page")) || 1);
	const setJob = (id: string | null) => setParams(id ? { job: id } : {}, { replace: true });
	const [submission, setSubmission] = useState<BulkRequest | null>(null);
	const cache = useQueryClient();
	const draftKey = ["bulk-editor", actor, mailboxId];
	const [localKey, setLocalKey] = useState<string | null>(null);
	const [draft, setDraft] = useState(() => cache.getQueryData<BatchDraft>(draftKey) ?? emptyBatch);
	const { csv, csvName, emailColumn, subject, body } = draft;
	const updateDraft = (changes: Partial<BatchDraft>) => {
		cache.setQueryDefaults(draftKey, { gcTime: Infinity });
		const next = cache.setQueryData<BatchDraft>(draftKey, (previous) => ({ ...(previous ?? emptyBatch), ...changes }));
		if (next) {
			setDraft(next);
			const { body, subject, emailColumn, csvName } = next;
			writeBulkDraftText(localKey, { body, subject, emailColumn, csvName });
		}
	};
	const setSubject = (value: string) => updateDraft({ subject: value });
	const setBody = (value: string) => updateDraft({ body: value });
	const [error, setError] = useState("");
	const [loaded, setLoaded] = useState(false);
	const bodyEl = useRef<HTMLTextAreaElement>(null);
	const subjectEl = useRef<HTMLInputElement>(null);
	const target = useRef<"subject" | "body">("body");
	const files = useAttachments(mailboxId);
	useEffect(() => {
		const key = bulkDraftKey(actor, mailboxId);
		setLocalKey(key);
		if (!key || cache.getQueryData(draftKey)) return;
		const saved = readBulkDraftText(key);
		if (!saved.csvName) {
			setDraft({ ...saved, csv: null });
			return;
		}
		let cancelled = false;
		void savedBulkCsv(key).then(async (file) => file ? await parseBulkCsvFile(file) : null).then((csv) => {
			if (!cancelled && !cache.getQueryData(draftKey)) setDraft({ ...saved, csv });
		}).catch(() => {
			if (!cancelled) setDraft({ ...saved, csv: null });
		});
		return () => { cancelled = true; };
	}, [actor, mailboxId, cache]);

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
		queryKey: ["bulk-progress", mailboxId, job, page],
		queryFn: () => bulkSend.progress(mailboxId, job!, page),
		enabled: Boolean(job),
		refetchInterval: (query) => query.state.data?.queued === 0 && ["done", "failed", "cancelled"].includes(query.state.data?.status ?? "") ? false : 2000,
	});
	const submit = useMutation({ mutationFn: (data: BulkRequest) => bulkSend.submit(mailboxId, data), onSuccess: ({ jobId }) => setJob(jobId) });

	const rows = useMemo(() => csv && emailColumn ? previewBulkRows(csv, emailColumn) : [], [csv, emailColumn]);
	const goodRows = useMemo(() => rows.filter((row) => !row.error), [rows]);
	const orderedRows = useMemo(() => [...rows].sort((a, b) => Number(Boolean(b.error)) - Number(Boolean(a.error))), [rows]);
	const blockedCount = rows.length - goodRows.length;
	const retryFailed = useMutation({ mutationFn: async (failed: { id: string }[]) => {
		const results = await Promise.allSettled(failed.map(({ id }) => bulkSend.retry(mailboxId, id)));
		await progress.refetch();
		if (results.some((result) => result.status === "rejected")) throw new Error("Some messages couldn’t be queued again.");
	} });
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
			operationId: crypto.randomUUID(), subject: ts.trim(), displaySubject: subject.trim(), text: tb,
			recipients: goodRows.map((row) => row.recipient),
			attachmentUploadIds: files.attachments.flatMap((file) => file.uploadId ? [file.uploadId] : []),
		};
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
				<p className="text-sm text-kumo-subtle">From <Tooltip content={mailbox.data.email} asChild><bdi dir="ltr" tabIndex={0} className="inline-block max-w-full truncate align-bottom font-medium text-kumo-default">{mailbox.data.email}</bdi></Tooltip></p>
				{job ? <Section heading="Sending Progress">
					{progress.isError ? <ErrorState title="Progress Could Not Load" onRetry={() => void progress.refetch()} /> : !status ? <SkeletonRows count={2} /> : <>
						<div role="progressbar" aria-label="Recipients processed" aria-valuenow={status.total - status.queued} aria-valuemax={status.total || 1} className="h-2 overflow-hidden rounded-full bg-kumo-fill">
							<div className="h-full rounded-full bg-kumo-brand" style={{ width: `${100 * (status.total - status.queued) / (status.total || 1)}%` }} />
						</div>
						<p role="status" className="text-sm tabular-nums"><strong>{status.sent}</strong> sent · <strong>{status.queued}</strong> queued · <strong>{status.failed}</strong> failed{status.unconfirmed > 0 && ` · ${status.unconfirmed} unconfirmed`}</p>
						{status.retryable?.length > 0 && <div><Button variant="secondary" loading={retryFailed.isPending} onClick={() => retryFailed.mutate(status.retryable)}>Retry {status.retryable.length} failed</Button></div>}
						{retryFailed.error && <p role="alert" className="text-sm text-kumo-danger">{retryFailed.error.message}</p>}
						{status.errors?.map((row, i) => <p key={i} className="break-words text-sm text-kumo-danger"><bdi dir="ltr">{row.email}</bdi> {row.error}</p>)}
						{done && <div><Button variant="primary" onClick={() => { forget(); setJob(null); updateDraft(emptyBatch); if (localKey) void storeBulkCsv(localKey, null).catch(() => undefined); files.reset(); }}>Start another bulk send</Button></div>}
					</>}
				</Section> : operation && <Section heading="Check Sending Progress">
					{recovery.isFetching || submit.isPending ? <SkeletonRows count={2} /> : submission ? <>
						<p className="text-sm text-kumo-subtle">Check whether this batch was queued before starting another.</p>
						{submit.isError && <p role="alert" className="text-sm text-kumo-danger">{submit.error.message}</p>}
						<div className="flex flex-wrap gap-2"><Button variant="secondary" onClick={() => submit.mutate(submission)}>Retry this batch</Button><Button variant="ghost" onClick={abandonReservation}>Edit batch</Button></div>
					</> : <ErrorState title="Batch Is Still Being Checked" onRetry={() => void recovery.refetch()} />}
				</Section>}
				{status && status.recipients?.length > 0 && <Section heading="Recipients">
					{(status.enqueued ?? 0) > 25 && <Pagination className="flex flex-wrap gap-2" page={page} perPage={25} totalCount={status.enqueued ?? 0} setPage={(next) => setParams({ job: job!, page: String(next) }, { replace: true })}>
						<Pagination.Info /><Pagination.Controls controls="simple" />
					</Pagination>}
					<RecordTable label="Batch recipients" rows={status.recipients} rowKey={(row) => row.emailId} columns={[
						{ label: "Recipient", render: (row) => <Link className="text-kumo-brand hover:underline" to={mailboxPath(mailboxId, "open", row.emailId)}><bdi dir="ltr">{row.email}</bdi></Link> },
						{ label: "Status", render: (row) => ({ sent: "Sent", unknown: "Unconfirmed", failed: "Failed", bounced: "Bounced", cancelled: "Cancelled" })[row.status] ?? "Queued" },
					]} />
				</Section>}
				{!job && <fieldset disabled={isLocked} className="min-w-0">
					<Section heading="Recipients" description="Upload a CSV with one email address per recipient.">
						<FilePicker label={csv ? "Replace CSV" : "Choose CSV"} accept=".csv,text/csv" onFiles={async ([file]) => {
							try {
								if (!file) return;
								const next = await parseBulkCsvFile(file);
								updateDraft({ csv: next, csvName: file.name, emailColumn: next.headers.find((header) => /^e.?mail( address)?$/i.test(header)) ?? "" });
								if (localKey) await storeBulkCsv(localKey, file).catch(() => undefined);
								setError("");
							} catch (cause) {
								setError(cause instanceof Error ? cause.message : "Choose another CSV.");
							}
						}} />
						{csv && <p dir="auto" className="break-all text-sm text-kumo-default">{csvName}</p>}
						{error && <p className="text-sm text-kumo-danger" role="alert">{error}</p>}
						{csv && <Select label="Column with email addresses" value={emailColumn} options={headers.map((value) => ({ value, label: value }))} onChange={(value) => updateDraft({ emailColumn: value })} className="max-w-sm" />}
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
							<div className="flex flex-wrap items-center justify-between gap-2">
								<p className="text-sm text-kumo-subtle">{goodRows.length} ready to send{blockedCount > 0 && ` · ${blockedCount} to skip`}</p>
								<Button variant="primary" className="w-full sm:w-auto" disabled={!ready || isLocked} onClick={reviewSend}>Review and send</Button>
							</div>
							<RecordTable label="Personalized emails" rows={orderedRows} rowKey={(row) => String(row.line)} pageSize={10} paginationTop columns={[
								{ label: "Recipient", render: (row) => row.email ? <Tooltip content={row.email} asChild><bdi dir="ltr" tabIndex={0} className="inline-block max-w-full truncate align-bottom">{row.email}</bdi></Tooltip> : `CSV line ${row.line}` },
								{ label: "Preview", render: (row) => row.error ? <span className="text-kumo-danger">{row.error}</span> : <div className="grid gap-1"><strong dir="auto">{mergePreview(ts, row.recipient)}</strong><p dir="auto" className="whitespace-pre-wrap">{mergePreview(tb, row.recipient)}</p></div> },
							]} />
							{goodRows.length > 0 && <p className="text-sm text-kumo-subtle">You can close this page after queuing. Mail will keep sending.</p>}
						</Section>
					</>}
				</fieldset>}
			</>}
		</div>
	</MailPage>;
}
