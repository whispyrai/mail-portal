import { Folders } from "../../../shared/folders.ts";
import type { MailboxDO } from "../../durableObject/index.ts";
import type { Env } from "../../types.ts";
import { draftBodyHtml, getMailboxStub } from "../email-helpers.ts";
import { arabicSignOffName, identitySignOff, resolveMailboxSignature } from "../mailbox-signature-settings.ts";
import { makeDraft, sentByMailbox, UnsupportedDraft, type DraftRequest, type DraftProgress } from "./drafts.ts";
import { emailAddress, isReplyableDraftMail } from "./replyable-mail.ts";
import { threadEvidence, writingBody, type MailEvidenceRow } from "./thread.ts";
import { personalHistory } from "./voice-history.ts";
import { isPracticeWriting, mailWritingText, readCompanyNotes, type SentWriting } from "./writing.ts";
import { arabicSentSignOff, shortSentSignOff } from "./draft-format.ts";
import { arabicText } from "./draft-language.ts";
import { resolveBrand } from "../../routes/brand.ts";
import { conversationSubject, runAiOperation } from "./operation.ts";
import type { CompanyNotes } from "../prompts.ts";

type MailStub = ReturnType<typeof getMailboxStub>;
export type DraftMailbox = { id: string; shared: boolean; owner: string | null };

export async function readDraftMailbox(env: Env, id: string) {
	const row = await env.DB.prepare("SELECT type, owner_user_id FROM mailboxes WHERE id = ? AND is_active = 1")
		.bind(id).first<{ type: string; owner_user_id: string | null }>();
	return row ? { id, owner: row.owner_user_id, shared: row.type === "SHARED" } : null;
}

type WritingReader = Pick<MailboxDO, "getEmailBodySource"> & {
	getThreadWritingRows(id: string): Promise<MailEvidenceRow[]>;
	getThreadEmails(id: string): Promise<unknown>;
	getEmail(id: string): Promise<unknown>;
};

export async function readDraftThread(reader: unknown, id: string, env?: Env) {
	const stub = reader as WritingReader;
	const rows: MailEvidenceRow[] = await stub.getThreadWritingRows(id);
	if (!rows.length) {
		const message = await stub.getEmail(id) as MailEvidenceRow | null;
		return threadEvidence(stub, message ? [message] : [], env);
	}
	const messages = await stub.getThreadEmails(id) as Pick<MailEvidenceRow, "id" | "attachments">[];
	const attachments = new Map(messages.map((message) => [message.id, message.attachments]));
	return threadEvidence(stub, rows.map((row) => ({ ...row, attachments: attachments.get(row.id) })), env);
}

async function teamExamples(env: Env, stub: MailStub, id: string): Promise<SentWriting[]> {
	const messages = await stub.getEmails({ folder: Folders.SENT, limit: 12 });
	const fetched = await Promise.all(messages.filter((m) => emailAddress(m.sender ?? "") === id).map((m) => stub.getEmail(m.id)));
	return (await Promise.all(fetched.map(async (m) => !m || isPracticeWriting(m.recipient, m.message_id) ? null : ({
		id: m.id, subject: m.subject ?? "", body: await writingBody(env, stub, m, 1200), threadId: m.thread_id ?? m.id,
		recipients: m.recipient ?? "",
	})))).filter((m) => m !== null);
}

export async function readDraftVoice(env: Env, stub: MailStub, box: DraftMailbox) {
	const history = box.shared ? await teamExamples(env, stub, box.id)
		: box.owner ? (await personalHistory(env, stub, box.id, box.owner)).samples : [];
	return history.map((mail) => ({ ...mail, body: mailWritingText(mail.body) }));
}

const greetingKey = (mailboxId: string) => `ai/greeting/${mailboxId}.json`;

export async function readDraftGreeting(env: Env, mailboxId: string) {
	return (await (await env.BUCKET.get(greetingKey(mailboxId)))?.json<{ greeting: string }>())?.greeting ?? null;
}

export async function writeDraftGreeting(env: Env, mailboxId: string, greeting: string) {
	await env.BUCKET.put(greetingKey(mailboxId), JSON.stringify({ greeting }));
	return greeting;
}

type DraftOptions = {
	signal?: AbortSignal;
	alreadyNeedsReply?: boolean;
	cachedOnly?: boolean;
	onStart?: () => Promise<void>;
	defer?: (work: Promise<unknown>) => void;
	progress?: DraftProgress;
};

async function writeMailboxDraft(env: Env, box: DraftMailbox, request: DraftRequest,
	thread: Awaited<ReturnType<typeof readDraftThread>>, company: CompanyNotes, options: DraftOptions) {
	const { signal, alreadyNeedsReply, progress, onStart, cachedOnly, defer } = options;
	const { id, shared, owner } = box;
	const stub = getMailboxStub(env, id);
	const threadMailboxId = "threadMailboxId" in request ? request.threadMailboxId?.toLowerCase() : undefined;
	const source = threadMailboxId && threadMailboxId !== id ? getMailboxStub(env, threadMailboxId) : stub;
	const [examples, settings, ledger, greeting] = await Promise.all([
		request.kind === "refine" ? [] : readDraftVoice(env, stub, box),
		env.BUCKET.get(`mailboxes/${id}.json`).then((o) => o?.json<{ signature?: unknown; fromName?: string }>()),
		"conversationId" in request ? source.getConversationLedger(request.conversationId) : null,
		request.kind === "refine" ? null : readDraftGreeting(env, id),
	]);
	const fallback = resolveMailboxSignature(settings?.signature, { enabled: true, text: identitySignOff(id) ?? "" }).text;
	const sent = [...thread].reverse().filter((mail) => sentByMailbox(mail, id) && emailAddress(mail.sender) === id);
	const senderName = settings?.fromName?.trim() || (ledger?.mailbox === id ? ledger.persona : null) || sent.find((m) => m.senderName)?.senderName;
	const brandName = resolveBrand(env.BRAND).name;
	const signature = fallback || (shared ? `The ${brandName} team`
		: shortSentSignOff(examples, id, sent.map((mail) => mail.body)) || ["Best regards,", senderName || id, brandName].join("\n"));
	const input = {
		request, mailboxId: id, actorUserId: shared ? id : owner ?? id, shared, company, senderName, examples, greeting: greeting ?? undefined,
		thread, threadMailboxId, signal, alreadyNeedsReply, progress, onStart, ledger, defer,
	};
	const result = cachedOnly ? await makeDraft(env, { ...input, cachedOnly: true }) : await makeDraft(env, input);
	if (!result) return null;
	const { language } = result;
	const arabicName = [senderName, ...sent.map((mail) => mail.senderName)].find((name) => name && arabicText(name)) ?? arabicSignOffName(id);
	const signOff = !shared && request.kind !== "refine" && language === "Arabic"
		? arabicSentSignOff([...sent.map((mail) => ({ ...mail, recipients: mail.recipient ?? "" })), ...examples], arabicName)
			|| (arabicText(signature) ? signature : arabicName)
		: undefined;
	const finalSignOff = signOff || signature;
	return { ...result, ...(request.kind === "refine" ? {} : { signOff: finalSignOff }) };
}

export async function prepareMailboxDraft(env: Env, box: DraftMailbox, request: DraftRequest,
	thread: Awaited<ReturnType<typeof readDraftThread>>, options: DraftOptions = {}) {
	const result = await writeMailboxDraft(env, box, request, thread, await readCompanyNotes(env), options);
	if (!result) throw new UnsupportedDraft();
	return result;
}

type MailboxDraft = NonNullable<Awaited<ReturnType<typeof writeMailboxDraft>>>;

export function readyDraft(draft: MailboxDraft) {
	return { state: "ready" as const, ...draft, body: draftBodyHtml(draft.text, draft.ownerBlanks) };
}

export async function readPreparedReply(env: Env, mailboxId: string, conversationId: string, messageId: string) {
	const [box, thread] = await Promise.all([
		readDraftMailbox(env, mailboxId), readDraftThread(getMailboxStub(env, mailboxId), conversationId, env),
	]);
	const latest = thread.at(-1);
	if (!box || latest?.id !== messageId || latest.folderId !== Folders.INBOX) return null;
	return writeMailboxDraft(env, box, { kind: "reply", automatic: true, conversationId, messageId }, thread,
		await readCompanyNotes(env), { cachedOnly: true, alreadyNeedsReply: true });
}

export async function warmArrivalDraft(env: Env, id: string, conversationId: string, messageId: string, defer?: DraftOptions["defer"]) {
	const stub = getMailboxStub(env, id);
	const [box, thread] = await Promise.all([readDraftMailbox(env, id), readDraftThread(stub, conversationId, env)]);
	const newest = thread.at(-1);
	if (!box || newest?.id !== messageId || newest.folderId !== Folders.INBOX || !isReplyableDraftMail(newest, id)) return;
	try {
		await runAiOperation(stub, { kind: "system", id: null }, "draft", conversationSubject(conversationId), undefined, (writing) =>
			prepareMailboxDraft(env, box, { kind: "reply", automatic: true, conversationId, messageId }, thread,
				{ alreadyNeedsReply: true, onStart: async () => writing(), defer }), true);
	} catch (error) {
		if (!(error instanceof UnsupportedDraft)) throw error;
	}
}
