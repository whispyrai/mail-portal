import { parseRecipientText } from "../../../shared/recipient-addresses.ts";
import { Folders } from "../../../shared/folders.ts";
import type { Env } from "../../types.ts";
import { draftBodyHtml, getFullEmail, getMailboxStub } from "../email-helpers.ts";
import { identitySignOff, resolveMailboxSignature } from "../mailbox-signature-settings.ts";
import { conversationBrief } from "./conversation.ts";
import { draftTarget, makeDraft, sentAnswerQuery, sentByMailbox, UnsupportedDraft, type DraftRequest } from "./drafts.ts";
import { emailAddress, isReplyableDraftMail } from "./replyable-mail.ts";
import { threadEvidence, writingBody, type MailEvidenceRow } from "./thread.ts";
import { personalHistory } from "./voice-history.ts";
import { isPracticeWriting, mailWritingText, readCompanyNotes, type SentWriting } from "./writing.ts";
import { cacheSelectedResponse, readSelectedResponse } from "./usage.ts";
import { shortSentSignOff } from "./draft-format.ts";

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

export async function prepareMailboxDraft(env: Env, box: DraftMailbox, request: DraftRequest,
	thread: Awaited<ReturnType<typeof readDraftThread>>, signal?: AbortSignal, alreadyNeedsReply = false, defer?: (work: Promise<unknown>) => void) {
	const { id, shared, owner } = box;
	const stub = getMailboxStub(env, id);
	const threadMailboxId = "threadMailboxId" in request ? request.threadMailboxId?.toLowerCase() : undefined;
	const answerQuery = shared || owner ? sentAnswerQuery({ mailboxId: id, request, thread, threadMailboxId }, shared ? null : owner) : null;
	const { target, outbound } = draftTarget({ mailboxId: id, request, thread, threadMailboxId });
	const contact = target && (outbound && sentByMailbox(target, threadMailboxId ?? id)
		? parseRecipientText(target.recipient ?? "")[0] : emailAddress(target.sender));
	const source = threadMailboxId && threadMailboxId !== id ? getMailboxStub(env, threadMailboxId) : stub;
	const [company, history, settings, brief, sentAnswers, related, greeting] = await Promise.all([
		readCompanyNotes(env),
		request.kind === "refine" ? [] : shared ? teamExamples(env, stub, id) :
			owner ? personalHistory(env, stub, id, owner).then((h) => h.samples) : [],
		env.BUCKET.get(`mailboxes/${id}.json`).then((o) => o?.json<{ signature?: unknown; fromName?: string }>()),
		"conversationId" in request && thread.length
			? conversationBrief(env, request.threadMailboxId ?? id, request.conversationId, thread, undefined, true).catch(() => null) : null,
		answerQuery ? stub.getSentDraftAnswers(answerQuery).catch(() => []) : [],
		contact && "conversationId" in request ? relatedDraftWriting(env, source, threadMailboxId ?? id, contact, request.conversationId).catch(() => []) : [],
		request.kind === "refine" ? null : readDraftGreeting(env, id),
	]);
	const examples = history.map((m) => ({ ...m, body: mailWritingText(m.body) }));
	const fallback = resolveMailboxSignature(settings?.signature, { enabled: true, text: identitySignOff(id) ?? "" }).text;
	const learned = shortSentSignOff(examples, id, [...thread].reverse().filter((mail) =>
		sentByMailbox(mail, id) && emailAddress(mail.sender) === id).map((mail) => mail.body));
	const signOff = learned || fallback;
	const senderName = settings?.fromName?.trim() || thread.find((m) => emailAddress(m.sender) === id)?.senderName;
	const result = await makeDraft(env, {
		request, mailboxId: id, actorUserId: shared ? id : owner ?? id, shared, company, senderName, examples, greeting: greeting ?? undefined, sentAnswers, related,
		signature: signOff, thread, threadMailboxId, signal, alreadyNeedsReply, defer,
		mode: !signal && (alreadyNeedsReply || request.kind === "follow-up") ? "background" : "on-demand",
		cachedOwed: brief ? { owedByUs: brief.owedByUs?.text, owedByThem: brief.owedByThem?.text } : undefined,
	});
	return { ...result, ...(request.kind === "refine" ? {} : { signOff }) };
}

const preparedIdentity = (mailboxId: string) => ({ feature: "prepared_reply", mailboxId });
const preparedKey = (messageId: string) => ["v13-draft-2", messageId];
type MailboxDraft = Awaited<ReturnType<typeof prepareMailboxDraft>>;
type PreparedReply = { draft?: MailboxDraft };

export function readyDraft(draft: MailboxDraft) {
	return { state: "ready" as const, ...draft, body: draftBodyHtml(draft.text, draft.ownerBlanks) };
}

export async function readPreparedReply(env: Env, mailboxId: string, conversationId: string, messageId: string) {
	const cached = await readSelectedResponse<PreparedReply>(env, preparedIdentity(mailboxId), preparedKey(messageId));
	if (!cached?.draft) return null;
	const latest = (await getMailboxStub(env, mailboxId).getThreadWritingRows(conversationId)).at(-1);
	return latest?.id === messageId && latest.folder_id === Folders.INBOX ? cached.draft : null;
}

export async function warmArrivalDraft(env: Env, id: string, conversationId: string, messageId: string, defer?: (work: Promise<unknown>) => void) {
	await cacheSelectedResponse<PreparedReply>(env, preparedIdentity(id), preparedKey(messageId), async () => {
		const [box, thread] = await Promise.all([draftMailbox(env, id), readDraftThread(getMailboxStub(env, id), conversationId, env)]);
		const newest = thread.at(-1);
		if (!box || newest?.id !== messageId || newest.folderId !== Folders.INBOX || !isReplyableDraftMail(newest, id)) return {};
		const request: DraftRequest = { kind: "reply", automatic: true, conversationId, messageId };
		try {
			return { draft: await prepareMailboxDraft(env, box, request, thread, undefined, true, defer) };
		} catch (error) {
			if (!(error instanceof UnsupportedDraft)) throw error;
			return {};
		}
	}, ({ draft }) => draft ? 7 * 24 * 60 * 60_000 : 15 * 60_000);
}
