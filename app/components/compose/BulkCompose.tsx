import { Banner, Button, Dialog, Input, inputVariants, Switch, Textarea } from "@cloudflare/kumo";
import { SparkleIcon, XIcon } from "@phosphor-icons/react";
import Document from "@tiptap/extension-document";
import Paragraph from "@tiptap/extension-paragraph";
import Text from "@tiptap/extension-text";
import { EditorContent, useEditor, type Editor, type JSONContent } from "@tiptap/react";
import { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import EmailIframe from "~/components/EmailIframe";
import { FilePicker } from "~/components/ui/FilePicker";
import type { ComposeAttachment } from "~/hooks/useAttachments";
import {
	csvBulkList,
	parseBulkCsvFile,
	personalHtml,
	personalText,
	readBulkList,
	withFirstLine,
	type BulkList,
} from "~/lib/bulk-recipients";
import { bulkSend } from "~/services/bulk-send";
import { messageMime } from "../../../shared/message-parts.ts";
import { FIRST_LINE_KEY, labelledTemplate, withoutFields } from "../../../shared/bulk-template.ts";
import { textDirection } from "../../../shared/bidi.ts";
import { BidiText } from "~/components/ui/BidiText";
import { MergeField } from "./MergeField";

/** Everything Bulk mode knows: who it goes to, the first line each person gets, and how it goes out. */
export function useBulkCompose({ mailboxId, subject, body, attachments }: {
	mailboxId: string;
	subject: string;
	body: string;
	attachments: ComposeAttachment[];
}) {
	const [pasted, setPasted] = useState("");
	const [csv, setCsv] = useState<{ name: string; list: BulkList } | null>(null);
	const [csvError, setCsvError] = useState("");
	const typed = useDeferredValue(pasted);
	const list = useMemo<BulkList>(() => {
		if (csv) return csv.list;
		try {
			return readBulkList(typed);
		} catch {
			return { fields: [], rows: [] };
		}
	}, [csv, typed]);
	const ready = useMemo(() => list.rows.filter((row) => !row.error), [list]);
	const skipped = useMemo(() => list.rows.filter((row) => row.error), [list]);

	const [firstLinesOn, setFirstLinesOn] = useState(false);
	const [lines, setLines] = useState<Record<string, string>>({});
	// Who the AI wrote a line for; clearing one keeps the person in the list so it can be written back.
	const [written, setWritten] = useState<ReadonlySet<string>>(new Set());
	const [writing, setWriting] = useState<{ done: number; total: number } | null>(null);
	const [linesError, setLinesError] = useState("");
	const run = useRef(0);

	async function writeFirstLines() {
		const id = ++run.current;
		const message = new DOMParser().parseFromString(body, "text/html").body.textContent?.trim() ?? "";
		const people = ready.map((row) => ({ email: row.recipient.email! })).filter(({ email }) => !(email in lines));
		setLinesError("");
		setWriting({ done: 0, total: people.length });
		const batches = Array.from({ length: Math.ceil(people.length / 10) }, (_, index) => people.slice(index * 10, index * 10 + 10));
		let done = 0;
		const worker = async () => {
			for (let batch = batches.shift(); batch && run.current === id; batch = batches.shift()) {
				const { lines: answered } = await bulkSend.firstLines(mailboxId, message, batch);
				if (run.current !== id) return;
				done += batch.length;
				setLines((previous) => ({ ...previous, ...Object.fromEntries(answered.map(({ email, line }) => [email, line ?? ""])) }));
				setWritten((previous) => new Set([...previous, ...answered.flatMap(({ email, line }) => line ? [email] : [])]));
				setWriting({ done, total: people.length });
			}
		};
		try {
			await Promise.all([worker(), worker(), worker()]);
		} catch (error) {
			if (run.current === id) setLinesError(error instanceof Error ? error.message : "First lines could not be written.");
		} finally {
			if (run.current === id) setWriting(null);
		}
	}

	function setFirstLines(on: boolean) {
		setFirstLinesOn(on);
		if (on) void writeFirstLines();
		else run.current += 1;
	}

	const withLines = firstLinesOn ? ready.filter((row) => written.has(row.recipient.email!)) : [];
	const html = firstLinesOn ? withFirstLine(body) : body;
	const [subjectEditor, setSubjectEditor] = useState<Editor | null>(null);
	const recipients = ready.map((row) => firstLinesOn ? { ...row.recipient, [FIRST_LINE_KEY]: lines[row.recipient.email!] ?? "" } : row.recipient);
	const notUploaded = attachments.filter((file) => file.status === "ready" && !file.uploadId);

	return {
		mailboxId, subject, subjectEditor, setSubjectEditor, pasted, csv, csvError, list, ready, skipped, firstLinesOn, lines, writing, linesError, withLines, html, recipients, notUploaded,
		setPasted(value: string) {
			setPasted(value);
			setCsv(null);
		},
		async chooseCsv(file: File) {
			try {
				setCsv({ name: file.name, list: csvBulkList(await parseBulkCsvFile(file)) });
				setCsvError("");
			} catch (error) {
				setCsvError(error instanceof Error ? error.message : "Choose another CSV.");
			}
		},
		clearCsv: () => setCsv(null),
		setFirstLines,
		editLine: (email: string, line: string) => setLines((previous) => ({ ...previous, [email]: line })),
		request(operationId: string) {
			return {
				operationId,
				subject: subject.trim(),
				displaySubject: labelledTemplate(subject, list.fields).trim(),
				html,
				recipients,
				attachmentUploadIds: attachments.flatMap((file) => file.uploadId ? [file.uploadId] : []),
			};
		},
	};
}

export type BulkCompose = ReturnType<typeof useBulkCompose>;

const plural = (count: number, one: string, many = `${one}s`) => `${count.toLocaleString()} ${count === 1 ? one : many}`;
const firstLineCount = (bulk: BulkCompose) => bulk.withLines.filter((row) => bulk.lines[row.recipient.email!]?.trim()).length;

function reasons(bulk: BulkCompose) {
	const counts = new Map<string, number>();
	for (const row of bulk.skipped) counts.set(row.error!, (counts.get(row.error!) ?? 0) + 1);
	return [...counts].map(([reason, count]) => `${count} ${reason.toLowerCase()}`).join(", ");
}

/** The To of a message to many people: paste addresses or choose a CSV, see who it goes to, and add first lines. */
export function BulkRecipients({ bulk, editor, onOnePerson, disabled }: {
	bulk: BulkCompose;
	editor: Editor | null;
	onOnePerson(): void;
	disabled: boolean;
}) {
	const [showSkipped, setShowSkipped] = useState(false);
	// A field goes where the cursor was last, the subject or the message; both keep their cursor while a button is pressed.
	const lastFocused = useRef<Editor | null>(null);
	useEffect(() => {
		const track = ({ target }: FocusEvent) => {
			if (!(target instanceof Node)) return;
			if (bulk.subjectEditor?.view.dom.contains(target)) lastFocused.current = bulk.subjectEditor;
			else if (editor?.view.dom.contains(target)) lastFocused.current = editor;
		};
		document.addEventListener("focusin", track);
		return () => document.removeEventListener("focusin", track);
	}, [editor, bulk.subjectEditor]);
	const insertField = (field: BulkList["fields"][number]) => {
		const target = lastFocused.current && !lastFocused.current.isDestroyed ? lastFocused.current : editor;
		target?.chain().focus().insertContent({ type: MergeField.name, attrs: { key: field.key, label: field.label } }).run();
	};
	const hasMessage = Boolean(new DOMParser().parseFromString(bulk.html, "text/html").body.textContent?.trim());
	return (
		<div className="grid gap-2">
			<div className="flex min-w-0 items-center gap-2">
				<span className="w-10 shrink-0 text-sm text-kumo-subtle">To</span>
				<span className="min-w-0 flex-1 text-sm font-medium text-kumo-default">Many people, each gets their own copy</span>
				<Button type="button" variant="ghost" size="xs" onClick={onOnePerson} disabled={disabled}>One person</Button>
			</div>
			{bulk.csv ? (
				<div className="flex min-w-0 items-center gap-2 rounded-md border border-kumo-line px-3 py-2 text-sm">
					<BidiText text={bulk.csv.name} className="min-w-0 flex-1 truncate" />
					<Button type="button" variant="ghost" shape="square" size="xs" icon={<XIcon size={14} />} aria-label={`Remove ${bulk.csv.name}`} onClick={bulk.clearCsv} disabled={disabled} />
				</div>
			) : (
				<Textarea
					aria-label="Recipients"
					placeholder="Paste email addresses, one per line or separated by commas, or a CSV with an email column"
					value={bulk.pasted}
					rows={4}
					dir="ltr"
					disabled={disabled}
					className="text-base sm:text-sm"
					onChange={(event) => bulk.setPasted(event.target.value)}
				/>
			)}
			<div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
				{!bulk.csv && <FilePicker label="Choose CSV" accept=".csv,text/csv" onFiles={([file]) => file && void bulk.chooseCsv(file)} />}
				{bulk.list.rows.length > 0 && (
					<p role="status" className="text-sm text-kumo-default tabular-nums">
						<strong>{plural(bulk.ready.length, "person", "people")}</strong> will get it
						{bulk.skipped.length > 0 && <>
							{` · ${bulk.skipped.length.toLocaleString()} skipped (${reasons(bulk)}) `}
							<Button type="button" variant="ghost" size="xs" onClick={() => setShowSkipped(!showSkipped)}>{showSkipped ? "Hide" : "Show"}</Button>
						</>}
					</p>
				)}
			</div>
			{bulk.csvError && <p role="alert" className="text-sm text-kumo-danger">{bulk.csvError}</p>}
			{showSkipped && bulk.skipped.length > 0 && (
				<ul className="grid max-h-40 gap-0.5 overflow-y-auto text-sm">
					{bulk.skipped.slice(0, 200).map((row) => (
						<li key={row.line} className="flex min-w-0 gap-2">
							<bdi dir="ltr" className="min-w-0 truncate text-kumo-default">{row.email || `Line ${row.line}`}</bdi>
							<span className="shrink-0 text-kumo-subtle">{row.error}</span>
						</li>
					))}
				</ul>
			)}
			{bulk.list.fields.length > 0 && editor && (
				<div className="flex min-w-0 flex-wrap items-center gap-1.5">
					<span className="me-1 text-sm text-kumo-subtle">Insert where you are typing</span>
					{bulk.list.fields.map((field) => (
						<Button key={field.key} type="button" size="xs" variant="secondary" disabled={disabled}
							onClick={() => insertField(field)}>
							<BidiText text={field.label} className="max-w-40 truncate" />
						</Button>
					))}
				</div>
			)}
			{bulk.ready.length > 0 && (
				<div className="grid gap-0.5 rounded-md border border-ai/30 px-3 py-2">
					<Switch
						label="Personal first line"
						checked={bulk.firstLinesOn}
						disabled={disabled || (!bulk.firstLinesOn && !hasMessage)}
						onCheckedChange={bulk.setFirstLines}
					/>
					<p className="text-xs text-kumo-subtle">
						{!hasMessage && !bulk.firstLinesOn
							? "Write the message first. AI then adds one opening line for each person you have written with before."
							: bulk.writing
								? `Writing first lines · ${bulk.writing.done.toLocaleString()} of ${bulk.writing.total.toLocaleString()}`
								: bulk.firstLinesOn
									? firstLineCount(bulk) > 0
										? `${plural(firstLineCount(bulk), "person", "people")} get a first line from your past mail with them. You see each one before sending.`
										: "No first line came from your past mail with these people, so everyone gets the message as written."
									: "AI adds one opening line for each person you have written with before, from that mail only."}
					</p>
					{bulk.linesError && <p role="alert" className="text-xs text-kumo-danger">{bulk.linesError}</p>}
				</div>
			)}
		</div>
	);
}

const SubjectDocument = Document.extend({ content: "paragraph" });
const FIELD = /\{\{\s*([\w.-]+)\s*\}\}/gu;

/** A subject's text with each {{key}} as its field node, named by the list's column when the list has it. */
function subjectContent(subject: string, fields: BulkList["fields"]): JSONContent {
	const content = subject.split(FIELD).flatMap((piece, index): JSONContent[] => index % 2
		? [{ type: MergeField.name, attrs: { key: piece, label: fields.find(({ key }) => key === piece)?.label ?? piece } }]
		: piece ? [{ type: "text", text: piece }] : []);
	return { type: "doc", content: [{ type: "paragraph", content }] };
}

/** The subject of a message to many people: one line of words and field chips; its value carries each field's key. */
export function BulkSubject({ bulk, value, onChange, onEnter, disabled }: {
	bulk: BulkCompose;
	value: string;
	onChange(subject: string): void;
	onEnter(): void;
	disabled: boolean;
}) {
	const { setSubjectEditor } = bulk;
	const editor = useEditor({
		extensions: [SubjectDocument, Paragraph, Text, MergeField],
		content: subjectContent(value, bulk.list.fields),
		editable: !disabled,
		onUpdate: ({ editor: current }) => onChange(current.getText()),
		editorProps: {
			attributes: { role: "textbox", "aria-label": "Subject", "aria-multiline": "false", class: "min-w-0 flex-1 whitespace-nowrap outline-none [&_p]:m-0" },
			// Enter moves on to the message; only Send sends.
			handleKeyDown: (_view, event) => {
				if (event.key !== "Enter" || event.isComposing) return false;
				event.preventDefault();
				onEnter();
				return true;
			},
		},
	});
	useEffect(() => {
		setSubjectEditor(editor);
		return () => setSubjectEditor(null);
	}, [editor, setSubjectEditor]);
	useEffect(() => editor?.setEditable(!disabled), [editor, disabled]);
	// A subject set from outside (a draft loading) is drawn again; what is typed here is already the editor's.
	useEffect(() => {
		if (editor && !editor.isDestroyed && editor.getText() !== value) editor.commands.setContent(subjectContent(value, bulk.list.fields), { emitUpdate: false });
	}, [editor, value, bulk.list.fields]);
	return (
		<div dir={textDirection(withoutFields(value)) ?? undefined} className={`relative flex items-center overflow-x-auto text-base sm:text-sm ${inputVariants({ parentFocusIndicator: true })}`}>
			<EditorContent editor={editor} className="flex min-w-0 flex-1" />
			{!value && <span aria-hidden="true" className="pointer-events-none absolute start-3 text-kumo-subtle">What’s this about?</span>}
		</div>
	);
}

/**
 * The last look before a message goes to many people: who gets it, three of their copies exactly as they will read
 * them, and every AI first line to edit. Send queues it; the progress then follows in a toast anywhere in the app.
 */
export function BulkReview({ bulk, open, onOpenChange, fromLabel, onQueued }: {
	bulk: BulkCompose;
	open: boolean;
	onOpenChange(open: boolean): void;
	fromLabel: string;
	onQueued(): void;
}) {
	const operation = useRef(crypto.randomUUID());
	const [sample, setSample] = useState(0);
	const [page, setPage] = useState(0);
	const [sending, setSending] = useState(false);
	const [error, setError] = useState("");
	const previews = useMemo(() => {
		const pool = bulk.recipients;
		if (pool.length <= 3) return pool;
		const picked = new Set<number>();
		for (let seed = sample * 7919 + 1; picked.size < 3; seed = (seed * 48271) % 2147483647) picked.add(seed % pool.length);
		return [...picked].map((index) => pool[index]!);
	}, [bulk.recipients, sample]);
	const linePage = bulk.withLines.slice(page * 10, page * 10 + 10);
	const count = bulk.ready.length;

	async function send() {
		setSending(true);
		setError("");
		try {
			await bulkSend.submit(bulk.mailboxId, bulk.request(operation.current));
			onQueued();
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : "It could not be queued. Try again.");
		} finally {
			setSending(false);
		}
	}

	return (
		<Dialog.Root open={open} onOpenChange={(next) => {
			if (sending) return;
			if (next) operation.current = crypto.randomUUID();
			onOpenChange(next);
		}}>
			<Dialog size="lg" className="flex min-w-0 max-h-[calc(100dvh-1rem)] w-[calc(100vw-1rem)] flex-col p-0 sm:min-w-[32rem] sm:w-[44rem]">
				<div className="flex shrink-0 items-center gap-2 border-b border-kumo-line px-4 py-3">
					<Dialog.Title className="min-w-0 flex-1 truncate text-base font-semibold text-kumo-default">Send to {plural(count, "Person", "People")}?</Dialog.Title>
					<Dialog.Close disabled={sending} render={(props) => <Button {...props} variant="ghost" shape="square" size="sm" icon={<XIcon size={16} />} aria-label="Back to the message" />} />
				</div>
				<div className="grid min-h-0 gap-4 overflow-y-auto px-4 py-3">
					<Dialog.Description className="text-sm text-kumo-subtle">
						Each person gets their own copy from <BidiText text={fromLabel} className="font-medium text-kumo-default" />. Replies come back to you as normal conversations.
						{bulk.skipped.length > 0 && ` ${plural(bulk.skipped.length, "entry", "entries")} skipped: ${reasons(bulk)}.`}
					</Dialog.Description>
					{bulk.notUploaded.length > 0 && (
						<Banner variant="error" text={`Remove ${bulk.notUploaded.map((file) => file.filename).join(", ")} and attach it again to send it to many people.`} />
					)}
					<section aria-label="Preview" className="grid gap-2">
						<div className="flex items-center gap-2">
							<h3 className="flex-1 text-sm font-semibold text-kumo-default">As {Math.min(3, count)} of Them Will Read It</h3>
							{count > 3 && <Button type="button" variant="ghost" size="xs" onClick={() => setSample(sample + 1)}>Show 3 others</Button>}
						</div>
						{previews.map((recipient) => (
							<article key={recipient.email} className="grid gap-1 rounded-md border border-kumo-line px-3 py-2">
								<p className="text-xs text-kumo-subtle">To <bdi dir="ltr" className="text-kumo-default">{recipient.email}</bdi></p>
								<BidiText as="p" text={personalText(bulk.request("").subject, recipient)} className="text-sm font-semibold text-kumo-default" />
								{/* The real mail viewer, with the HTML each copy goes out with (workers/routes/bulk-api.ts). */}
								<EmailIframe messageId={`bulk-preview-${recipient.email}`} body={personalHtml(messageMime(bulk.html).html, recipient)} mailboxId={bulk.mailboxId} linksOff />
							</article>
						))}
					</section>
					{bulk.withLines.length > 0 && (
						<section aria-label="First lines" className="grid gap-2">
							<h3 className="flex items-center gap-1.5 text-sm font-semibold text-ai"><SparkleIcon size={14} weight="fill" aria-hidden="true" />First Lines ({bulk.withLines.length.toLocaleString()})</h3>
							{linePage.map((row) => (
								<div key={row.recipient.email} className="grid gap-1 sm:grid-cols-[minmax(0,12rem)_minmax(0,1fr)] sm:items-center sm:gap-2">
									<bdi dir="ltr" className="truncate text-xs text-kumo-subtle">{row.recipient.email}</bdi>
									<Input aria-label={`First line for ${row.recipient.email}`} dir="auto" size="sm" className="text-base sm:text-sm"
										value={bulk.lines[row.recipient.email!] ?? ""} onChange={(event) => bulk.editLine(row.recipient.email!, event.target.value)} />
								</div>
							))}
							{bulk.withLines.length > 10 && (
								<div className="flex items-center gap-2 text-xs text-kumo-subtle tabular-nums">
									<span className="flex-1">{page * 10 + 1}–{Math.min(bulk.withLines.length, page * 10 + 10)} of {bulk.withLines.length.toLocaleString()}</span>
									<Button type="button" variant="ghost" size="xs" disabled={page === 0} onClick={() => setPage(page - 1)}>Previous</Button>
									<Button type="button" variant="ghost" size="xs" disabled={(page + 1) * 10 >= bulk.withLines.length} onClick={() => setPage(page + 1)}>Next</Button>
								</div>
							)}
							<p className="text-xs text-kumo-subtle">Clear a line to send that person the message as written.</p>
						</section>
					)}
					{error && <div role="alert"><Banner variant="error" text={error} /></div>}
				</div>
				<div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-kumo-line px-4 py-3 pb-safe">
					<Dialog.Close disabled={sending} render={(props) => <Button {...props} type="button" variant="ghost">Back</Button>} />
					<Button type="button" variant="primary" className="ms-auto max-sm:flex-1" loading={sending} disabled={sending || bulk.notUploaded.length > 0 || count === 0} onClick={() => void send()}>
						{error ? "Try again" : `Send to ${plural(count, "person", "people")}`}
					</Button>
				</div>
			</Dialog>
		</Dialog.Root>
	);
}
