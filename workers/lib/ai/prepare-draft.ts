import { Folders } from "../../../shared/folders.ts";
import type { Env } from "../../types.ts";
import { getFullEmail, getMailboxStub } from "../email-helpers.ts";
import { identitySignOff, normalizeEffectiveSignature } from "../mailbox-signature-settings.ts";
import { classifyPeopleConversation, conversationBrief } from "./conversation.ts";
import { makeDraft, sentAnswerQuery, sentByMailbox, type DraftRequest } from "./drafts.ts";
import { emailAddress, isReplyableDraftMail } from "./replyable-mail.ts";
import { threadEvidence, writingBody, type MailEvidenceRow } from "./thread.ts";
import { personalHistory } from "./voice-history.ts";
import { extractSentSignature, isPracticeWriting, mailWritingText, readCompanyNotes, type SentWriting } from "./writing.ts";

type MailStub = ReturnType<typeof getMailboxStub>;
type ThreadAttachmentsReader = {
	getThreadEmails(id: string): Promise<Pick<MailEvidenceRow, "id" | "attachments">[]>;
};
export type DraftMailbox = { id: string; shared: boolean; owner: string | null };

export async function draftMailbox(env: Env, id: string) {
	const row = await env.DB.prepare("SELECT type, owner_user_id FROM mailboxes WHERE id = ? AND is_active = 1")
		.bind(id).first<{ type: string; owner_user_id: string | null }>();
	return row ? { id, owner: row.owner_user_id, shared: row.type === "SHARED" } : null;
}

export async function readDraftThread(stub: MailStub, id: string, env?: Env) {
	const rows: MailEvidenceRow[] = await stub.getThreadWritingRows(id);
	if (!rows.length) return threadEvidence(stub, [await getFullEmail(stub, id)].filter((m) => m !== null), env);
	const messages = await (stub as unknown as ThreadAttachmentsReader).getThreadEmails(id);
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

const greetingKey = (mailboxId: string) => `ai/greeting/${mailboxId}.json`;

export async function readDraftGreeting(env: Env, mailboxId: string) {
	return (await (await env.BUCKET.get(greetingKey(mailboxId)))?.json<{ greeting: string }>())?.greeting ?? null;
}

export async function writeDraftGreeting(env: Env, mailboxId: string, greeting: string) {
	await env.BUCKET.put(greetingKey(mailboxId), JSON.stringify({ greeting }));
	return greeting;
}

async function storedGreeting(env: Env, box: DraftMailbox, examples: SentWriting[]) {
	// Store the opening pattern once, without the correspondent's name.
	const saved = await readDraftGreeting(env, box.id);
	if (saved !== null) return saved;
	const greetings = examples.flatMap(({ body }) => /^(Hi|Hello|Dear|Hey|أهلاً|أهلا|مرحباً|مرحبا|السلام عليكم)(?=[\s،,!])/iu.exec(body)?.[0] ?? []);
	const recurring = greetings.find((greeting) => greetings.filter((g) => g.toLowerCase() === greeting.toLowerCase()).length >= 2);
	if (!recurring) return "";
	const written = await env.BUCKET.put(greetingKey(box.id), JSON.stringify({ greeting: recurring }), { onlyIf: { etagDoesNotMatch: "*" } });
	return written ? recurring : await readDraftGreeting(env, box.id) ?? recurring;
}

export async function prepareMailboxDraft(env: Env, box: DraftMailbox, request: DraftRequest,
	thread: Awaited<ReturnType<typeof readDraftThread>>, signal?: AbortSignal, alreadyNeedsReply = false, defer?: (work: Promise<unknown>) => void) {
	const { id, shared, owner } = box;
	const stub = getMailboxStub(env, id);
	const threadMailboxId = "threadMailboxId" in request ? request.threadMailboxId?.toLowerCase() : undefined;
	const answerQuery = shared || owner ? sentAnswerQuery({ mailboxId: id, request, thread, threadMailboxId }, shared ? null : owner) : null;
	const [company, history, settings, brief, sentAnswers] = await Promise.all([
		readCompanyNotes(env),
		request.kind === "refine" ? [] : shared ? teamExamples(env, stub, id) :
			owner ? personalHistory(env, stub, id, owner).then((h) => h.samples) : [],
		env.BUCKET.get(`mailboxes/${id}.json`).then((o) => o?.json<{ signature?: unknown; fromName?: string }>()),
		"conversationId" in request && thread.length
			? conversationBrief(env, request.threadMailboxId ?? id, request.conversationId, thread, undefined, true).catch(() => null) : null,
		answerQuery ? stub.getSentDraftAnswers(answerQuery).catch(() => []) : [],
	]);
	const examples = history.map((m) => ({ ...m, body: mailWritingText(m.body) }));
	const greeting = request.kind !== "refine" ? await storedGreeting(env, box, examples) : "";
	const signature = normalizeEffectiveSignature(settings?.signature);
	const signOff = settings?.signature !== undefined ? signature.enabled ? signature.text : "" :
		identitySignOff(id) ?? (!shared ? extractSentSignature(examples, id) : "");
	const senderName = settings?.fromName?.trim() || thread.find((m) => emailAddress(m.sender) === id)?.senderName;
	return makeDraft(env, {
		request, mailboxId: id, actorUserId: shared ? id : owner ?? id, shared, company, senderName, examples, greeting, sentAnswers,
		signature: signOff, thread, threadMailboxId, signal, alreadyNeedsReply, defer,
		mode: !signal && (alreadyNeedsReply || request.kind === "follow-up") ? "background" : "on-demand",
		cachedOwed: brief ? { owedByUs: brief.owedByUs?.text, owedByThem: brief.owedByThem?.text } : undefined,
	});
}

export async function replyAvailability(env: Env, mailboxId: string, thread: Awaited<ReturnType<typeof readDraftThread>>, messageId?: string) {
	const newest = thread.at(-1);
	if (!newest) return "hidden";
	if (sentByMailbox(newest, mailboxId)) return "manual";
	const target = messageId ? thread.find((m) => m.id === messageId) ?? newest : newest;
	if (sentByMailbox(target, mailboxId) || !isReplyableDraftMail(target, mailboxId)) return "hidden";
	const label = await classifyPeopleConversation(env, { mailboxId, category: "people", newest: target, outgoing: false });
	return label?.label === "needs_reply" ? target === newest ? "automatic" : "manual" : "hidden";
}

export async function warmArrivalDraft(env: Env, id: string, conversationId: string, messageId: string, defer?: (work: Promise<unknown>) => void) {
	const [box, thread] = await Promise.all([draftMailbox(env, id), readDraftThread(getMailboxStub(env, id), conversationId, env)]);
	const newest = thread.at(-1);
	if (!box || newest?.id !== messageId || newest.folderId !== Folders.INBOX || !isReplyableDraftMail(newest, id)) return;
	await prepareMailboxDraft(env, box, { kind: "reply", automatic: true, conversationId, messageId }, thread, undefined, true, defer);
}
