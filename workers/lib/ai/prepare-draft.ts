import { parseRecipientText } from "../../../shared/recipient-addresses.ts";
import { Folders } from "../../../shared/folders.ts";
import type { Env } from "../../types.ts";
import { draftBodyHtml, getFullEmail, getMailboxStub } from "../email-helpers.ts";
import { arabicSignOffName, identitySignOff, resolveMailboxSignature } from "../mailbox-signature-settings.ts";
import { draftContext, draftTarget, makeDraft, NothingToAnswer, sentAnswerQuery, sentByMailbox, UnsupportedDraft, type DraftRequest, type DraftProgress } from "./drafts.ts";
import { emailAddress, isReplyableDraftMail } from "./replyable-mail.ts";
import { threadEvidence, writingBody, type MailEvidenceRow } from "./thread.ts";
import { personalHistory } from "./voice-history.ts";
import { isPracticeWriting, mailWritingText, readCompanyNotes, type SentWriting } from "./writing.ts";
import { arabicSentSignOff, shortSentSignOff } from "./draft-format.ts";
import { arabicText } from "./draft-language.ts";
import { resolveBrand } from "../../routes/brand.ts";
import type { CompanyNotes } from "../prompts.ts";
import { conversationDraftJob } from "./conversation-draft-job.ts";

type MailStub = ReturnType<typeof getMailboxStub>;
type ThreadContentReader = {
	getThreadEmails(id: string): Promise<Pick<MailEvidenceRow, "id" | "body" | "attachments">[]>;
};
export type DraftMailbox = { id: string; shared: boolean; owner: string | null };

async function draftMailbox(env: Env, id: string) {
	const row = await env.DB.prepare("SELECT type, owner_user_id FROM mailboxes WHERE id = ? AND is_active = 1")
		.bind(id).first<{ type: string; owner_user_id: string | null }>();
	return row ? { id, owner: row.owner_user_id, shared: row.type === "SHARED" } : null;
}

export async function readDraftThread(stub: MailStub, id: string, env?: Env) {
	const rows: MailEvidenceRow[] = await stub.getThreadWritingRows(id);
	if (!rows.length) return threadEvidence(stub, [await getFullEmail(stub, id)].filter((m) => m !== null), env);
	const messages = await (stub as unknown as ThreadContentReader).getThreadEmails(id);
	const content = new Map(messages.map(({ id, ...message }) => [id, message]));
	return threadEvidence(stub, rows.map((row) => ({ ...row, ...content.get(row.id) })), env);
}

async function teamExamples(env: Env, stub: MailStub, id: string): Promise<SentWriting[]> {
	const messages = await stub.getEmails({ folder: Folders.SENT, limit: 12 });
	const fetched = await Promise.all(messages.filter((m) => emailAddress(m.sender ?? "") === id).map((m) => stub.getEmail(m.id)));
	return (await Promise.all(fetched.map(async (m) => !m || isPracticeWriting(m.recipient, m.message_id) ? null : ({
		id: m.id, subject: m.subject ?? "", body: await writingBody(env, stub, m, 1200), threadId: m.thread_id ?? m.id,
		recipients: m.recipient ?? "",
	})))).filter((m) => m !== null);
}

const greetingKey = (mailboxId: string) => `ai/greeting/${mailboxId}.json`;

export async function readDraftGreeting(env: Env, mailboxId: string) {
	return (await (await env.BUCKET.get(greetingKey(mailboxId)))?.json<{ greeting: string }>())?.greeting ?? null;
}

export async function writeDraftGreeting(env: Env, mailboxId: string, greeting: string) {
	await env.BUCKET.put(greetingKey(mailboxId), JSON.stringify({ greeting }));
	return greeting;
}

async function relatedDraftWriting(env: Env, stub: MailStub, mailboxId: string, address: string, current: string) {
	const people = await stub.listMailPeople(mailboxId, { q: address, sort: "recent", limit: 5, cursor: null });
	const person = people.status === "ready" ? people.people.find((entry) => entry.address === address) : undefined;
	if (!person) return [];
	const detail = await stub.getMailPerson(mailboxId, person.id);
	if (detail.status !== "ready") return [];
	const related = detail.person?.conversations.filter(({ conversationId }) => conversationId !== current).slice(0, 3) ?? [];
	return Promise.all(related.map(async ({ conversationId }) => threadEvidence(stub,
		(await stub.getThreadWritingRows(conversationId)).filter(({ folder_id }) =>
			folder_id !== Folders.TRASH && folder_id !== Folders.JUNK).slice(-2), env)));
}

type DraftOptions = {
	signal?: AbortSignal;
	alreadyNeedsReply?: boolean;
	defer?: (work: Promise<unknown>) => void;
	progress?: DraftProgress;
};

async function writeMailboxDraft(env: Env, box: DraftMailbox, request: DraftRequest,
	thread: Awaited<ReturnType<typeof readDraftThread>>, company: CompanyNotes, options: DraftOptions) {
	const { signal, alreadyNeedsReply, defer, progress } = options;
	const { id, shared, owner } = box;
	const stub = getMailboxStub(env, id);
	const threadMailboxId = "threadMailboxId" in request ? request.threadMailboxId?.toLowerCase() : undefined;
	const answerQuery = shared || owner ? sentAnswerQuery({ mailboxId: id, request, thread, threadMailboxId }, shared ? null : owner) : null;
	const { target, outbound } = draftTarget({ mailboxId: id, request, thread, threadMailboxId });
	const contact = target && (outbound && sentByMailbox(target, threadMailboxId ?? id)
		? parseRecipientText(target.recipient ?? "")[0] : emailAddress(target.sender));
	const source = threadMailboxId && threadMailboxId !== id ? getMailboxStub(env, threadMailboxId) : stub;
	const [history, settings, ledger, sentAnswers, related, greeting] = await Promise.all([
		request.kind === "refine" ? [] : shared ? teamExamples(env, stub, id) :
			owner ? personalHistory(env, stub, id, owner).then((h) => h.samples) : [],
		env.BUCKET.get(`mailboxes/${id}.json`).then((o) => o?.json<{ signature?: unknown; fromName?: string }>()),
		"conversationId" in request ? source.getConversationLedger(request.conversationId).catch(() => null) : null,
		answerQuery ? stub.getSentDraftAnswers(answerQuery).catch(() => []) : [],
		contact && "conversationId" in request ? relatedDraftWriting(env, source, threadMailboxId ?? id, contact, request.conversationId).catch(() => []) : [],
		request.kind === "refine" ? null : readDraftGreeting(env, id),
	]);
	const examples = history.map((m) => ({ ...m, body: mailWritingText(m.body) }));
	const fallback = resolveMailboxSignature(settings?.signature, { enabled: true, text: identitySignOff(id) ?? "" }).text;
	const sent = [...thread].reverse().filter((mail) => sentByMailbox(mail, id) && emailAddress(mail.sender) === id);
	const senderName = settings?.fromName?.trim() || (ledger?.mailbox === id ? ledger.persona : null) || sent.find((m) => m.senderName)?.senderName;
	const brandName = resolveBrand(env.BRAND).name;
	const signature = fallback || (shared ? `The ${brandName} team`
		: shortSentSignOff(examples, id, sent.map((mail) => mail.body)) || ["Best regards,", senderName || id, brandName].join("\n"));
	const input = {
		request, mailboxId: id, actorUserId: shared ? id : owner ?? id, shared, company, senderName, examples, greeting: greeting ?? undefined, sentAnswers, related,
		signature, thread, threadMailboxId, signal, alreadyNeedsReply, defer, progress,
		mode: (request.kind === "reply" && request.automatic ? "background" : "on-demand") as "background" | "on-demand",
		cachedOwed: ledger ? {
			owedByUs: [...ledger.asks.filter((item) => item.by === "them"), ...ledger.commitments.filter((item) => item.by === "us")]
				.filter((item) => item.status === "open").slice(-6).map((item) => item.source.text.slice(0, 240)).join(" "),
			owedByThem: [...ledger.asks.filter((item) => item.by === "us"), ...ledger.commitments.filter((item) => item.by === "them")]
				.filter((item) => item.status === "open").slice(-6).map((item) => item.source.text.slice(0, 240)).join(" "),
		} : undefined,
	};
	const { language } = draftContext(input);
	const arabicName = [senderName, ...sent.map((mail) => mail.senderName)].find((name) => name && arabicText(name)) ?? arabicSignOffName(id);
	const signOff = !shared && request.kind !== "refine" && language === "Arabic"
		? arabicSentSignOff([...sent.map((mail) => ({ ...mail, recipients: mail.recipient ?? "" })), ...examples], arabicName)
			|| (arabicText(signature) ? signature : arabicName)
		: undefined;
	const finalSignOff = signOff || signature;
	const result = await makeDraft(env, { ...input, signature: finalSignOff });
	return { ...result, ...(request.kind === "refine" ? {} : { signOff: finalSignOff }) };
}

export async function prepareMailboxDraft(env: Env, box: DraftMailbox, request: DraftRequest,
	thread: Awaited<ReturnType<typeof readDraftThread>>, options: DraftOptions = {}) {
	const company = await readCompanyNotes(env);
	const write = () => writeMailboxDraft(env, box, request, thread, company, options);
	const latest = thread.at(-1);
	if (!latest || request.kind !== "reply" || request.regeneration || request.note) return write();
	const source = request.threadMailboxId?.toLowerCase() || box.id;
	const { target, outbound } = draftTarget({ request, thread, mailboxId: box.id, threadMailboxId: source });
	if (!target || (!request.automatic && target !== latest)) return write();
	if (request.automatic && outbound) throw new NothingToAnswer("We sent the latest message.", false);
	if (outbound) return write();

	const job = conversationDraftJob(env, box.id, draftJobKey(source, request.conversationId, latest.id, company));
	if (request.automatic) return job.run(write, options.signal, options.defer);
	return (await job.ready<MailboxDraft>()) ?? write();
}

function draftJobKey(source: string, conversationId: string, latestId: string, company: CompanyNotes) {
	return ["company-notes", source, conversationId, latestId, JSON.stringify(company)];
}

type MailboxDraft = Awaited<ReturnType<typeof writeMailboxDraft>>;

export function readyDraft(draft: MailboxDraft) {
	return { state: "ready" as const, ...draft, body: draftBodyHtml(draft.text, draft.ownerBlanks) };
}

export async function readPreparedReply(env: Env, mailboxId: string, conversationId: string, messageId: string) {
	const latest = (await getMailboxStub(env, mailboxId).getThreadWritingRows(conversationId)).at(-1);
	if (latest?.id !== messageId || latest.folder_id !== Folders.INBOX) return null;
	const notes = await readCompanyNotes(env);
	return conversationDraftJob(env, mailboxId, draftJobKey(mailboxId, conversationId, messageId, notes)).ready<MailboxDraft>();
}

export async function warmArrivalDraft(env: Env, id: string, conversationId: string, messageId: string, defer?: (work: Promise<unknown>) => void) {
	const [box, thread] = await Promise.all([draftMailbox(env, id), readDraftThread(getMailboxStub(env, id), conversationId, env)]);
	const newest = thread.at(-1);
	if (!box || newest?.id !== messageId || newest.folderId !== Folders.INBOX || !isReplyableDraftMail(newest, id)) return;
	try {
		await prepareMailboxDraft(env, box, { kind: "reply", automatic: true, conversationId, messageId }, thread, { alreadyNeedsReply: true, defer });
	} catch (error) {
		if (!(error instanceof UnsupportedDraft)) throw error;
	}
}
