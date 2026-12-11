import { z } from "zod";
import { parseRecipientText } from "../../../shared/recipient-addresses.ts";
import { parseOwnerBlanks } from "../../../shared/owner-blanks.ts";
import type { SentAnswer, SentAnswerQuery } from "./sent-answers.ts";
import { Folders } from "../../../shared/folders.ts";
import type { Env } from "../../types.ts";
import { arabicSignOffName } from "../mailbox-signature-settings.ts";
import type { CompanyNotes } from "../prompts.ts";
import { aiContextAsUntrustedData } from "../ai-input-bounds.ts";
import { classifyPeopleConversation } from "./conversation.ts";
import { arabicText } from "./draft-language.ts";
import { emailAddress, isReplyableDraftMail } from "./replyable-mail.ts";
import { aiDeadline, AiTimedOut, cacheSelectedResponse, modelText, runTextModel } from "./usage.ts";
import { GPT_OSS } from "./model-rates.ts";
import type { SentWriting } from "./writing.ts";
import { FOLLOW_UP_MIN_AGE_MS } from "./follow-up.ts";

export const DRAFT_MODEL = GPT_OSS;
const VERSION = 7;
export const ON_DEMAND_DRAFT_MS = 9_500;
export const BACKGROUND_DRAFT_MS = 60_000;

export type MailEvidence = { id: string; date?: string; authored?: boolean; sender: string; senderName?: string; subject: string; body: string; attachmentNames?: string[]; recipient?: string; folderId?: string; rawHeaders?: string | null };
const regeneration = { regeneration: z.object({ id: z.string().uuid(), previous: z.string().max(3600).optional() }).optional() };
const conversation = { conversationId: z.string().min(1).max(200), threadMailboxId: z.string().min(1).max(320).optional(), messageId: z.string().min(1).max(200).optional() };
export const draftSchema = z.discriminatedUnion("kind", [
	z.object({ ...regeneration, ...conversation, kind: z.literal("reply"), automatic: z.boolean().optional(), writeAnyway: z.boolean().optional() }),
	z.object({ ...regeneration, ...conversation, kind: z.literal("follow-up") }),
	z.object({ ...regeneration, kind: z.literal("new"), prompt: z.string().trim().min(1).max(2000), recipient: z.string().max(320).optional() }),
	z.object({ kind: z.literal("refine"), action: z.enum(["shorter", "warmer", "more-formal", "arabic", "english"]), text: z.string().trim().min(1).max(5000) }),
]);
export type DraftRequest = z.infer<typeof draftSchema>;
type DraftInput = {
	request: DraftRequest; mailboxId: string; actorUserId: string; shared: boolean; company: CompanyNotes;
	examples: SentWriting[]; sentAnswers?: SentAnswer[]; signature: string; greeting?: string; senderName?: string; thread: MailEvidence[];
	threadMailboxId?: string; now?: number; model?: string; signal?: AbortSignal;
	mode?: "background" | "on-demand";
	cachedOwed?: { owedByUs?: string | null; owedByThem?: string | null };
	alreadyNeedsReply?: boolean;
	bulkOpening?: boolean;
	defer?: (work: Promise<unknown>) => void;
};

export class UnsupportedDraft extends Error {
	readonly reason?: string;
	constructor(message = "Couldn’t write this one. Try again.", reason?: string) { super(message); this.reason = reason; }
}
export class NothingToAnswer extends UnsupportedDraft {
	readonly canWriteAnyway: boolean;
	constructor(reason: string, canWriteAnyway = true) { super(`Nothing to answer. ${reason}`, reason); this.canWriteAnyway = canWriteAnyway; }
}

export function sentByMailbox(mail: MailEvidence, mailbox: string) {
	return mail.authored === true || (mail.folderId === Folders.SENT && emailAddress(mail.sender) === mailbox.toLowerCase());
}

export function draftEvidence(thread: MailEvidence[], mailbox: string, targetId?: string, threadMailbox = mailbox) {
	const isOurs = (m: MailEvidence) => sentByMailbox(m, mailbox) || sentByMailbox(m, threadMailbox);
	const picked = new Set([thread[0], ...thread.slice(-7), ...thread.filter(isOurs).slice(-3), thread.find((m) => m.id === targetId)]);
	return thread.filter((m) => picked.has(m)).map((m) => ({
		id: m.id, side: isOurs(m) ? "mailbox" : "correspondent", date: m.date,
		sender: m.sender.slice(0, 180), senderName: m.senderName?.slice(0, 120), subject: m.subject.slice(0, 200),
		body: m.body.slice(0, m.id === targetId ? 14_000 : 1000),
		attachmentNames: m.attachmentNames?.map((name) => name.replace(/\s+/gu, " ").slice(0, 255)),
	}));
}

const CLOSING = /^(?:best(?: wishes| regards)?|(?:kind|warm) regards|regards|cheers|sincerely(?: yours)?|yours (?:truly|sincerely|faithfully)|all the best|with thanks|many thanks|thanks(?: again)?|thank you|مع (?:أطيب|اطيب|خالص|فائق) (?:التحيات|التحية|التقدير|الاحترام)|مع التحية|تحياتي|أطيب التحيات|تحياتي لكم|دمت بخير|شكراً|شكرًا|شكرا|جزاكم الله خيراً|cordialement|bien cordialement|bien à vous|salutations distinguées|atentamente|saludos(?: cordiales)?|un saludo|cordiali saluti|mit freundlichen grüßen|beste grüße|com os melhores cumprimentos|atenciosamente|よろしくお願いいたします|敬具|此致|敬礼|감사합니다)[,،.:!。！]*$/iu;
const POLITE_ACK = /^(?:thanks(?: again)?|thank you|شكراً|شكرًا|شكرا|감사합니다)[.!。！]*$/iu;

function closingLine(line: string, names: Set<string>) {
	if (CLOSING.test(line)) return true;
	const parts = /^(.+?)[,،]\s+(.+)$/u.exec(line);
	if (!parts || !CLOSING.test(parts[1]!)) return false;
	const name = parts[2]!;
	return names.has(name.toLowerCase()) ||
		/^\p{Lu}[\p{L}.’'-]*(?:\s+\p{Lu}[\p{L}.’'-]*){0,3}$/u.test(name) ||
		(/\p{Script=Arabic}/u.test(parts[1]!) && /^(?:\p{Script=Arabic}+\s+){0,3}\p{Script=Arabic}+$/u.test(name));
}

function trimSignature(text: string, signature: string, ...senderNames: (string | undefined)[]) {
	const lines = text.trim().split(/\r?\n/);
	const key = (line: string) => line.normalize("NFKC").trim().toLowerCase();
	const footer = signature.trim().split(/\r?\n/).map(key).filter(Boolean);
	const names = new Set([...senderNames, ...footer].filter((line): line is string => !!line).flatMap((line) => [key(line), key(line).split(/\s+/)[0]!]));
	let end = lines.length;
	for (let i = lines.length - 1; i > 0; i--) {
		const line = lines[i]!.trim();
		if (!line) continue;
		const tail = lines.slice(i, end).filter((part) => part.trim());
		const footerTail = footer.slice(-tail.length);
		if (footerTail.length === tail.length && tail.every((part, index) => key(part) === footerTail[index])) {
			end = i;
		} else if (tail.length === 1 && names.has(key(line))) {
			end = i;
		} else if (tail.length <= 8 && closingLine(line, names) &&
			(!POLITE_ACK.test(line) || tail.length > 1 || end < lines.length) &&
			tail.slice(1).every((part) => part.trim().length <= 120 && !/[?!؟。！]$/u.test(part.trim()))) {
			end = i;
		}
	}
	return lines.slice(0, end).join("\n").trimEnd();
}

export function writerExamples(input: DraftInput, correspondent: string, languageText: string) {
	const threadIds = new Set(input.thread.map((m) => m.id));
	const conversation = "conversationId" in input.request ? input.request.conversationId : undefined;
	const eligible = input.examples.filter((m) => !threadIds.has(m.id) && (!conversation || m.threadId !== conversation) && m.body.trim().length >= 15);
	const priority = (m: SentWriting) => Number(parseRecipientText(m.recipients).includes(correspondent)) * 2 +
		Number(arabicText(m.body) === arabicText(languageText));
	const ordered = input.shared ? eligible : eligible.sort((a, b) => priority(b) - priority(a));
	const seen = new Set<string>();
	return ordered.filter((m) => {
		const key = m.threadId || m.id;
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	}).slice(0, 3).map((m) => trimSignature(m.body.trim(), input.signature, input.senderName).slice(0, 650));
}

export function draftTarget(input: Pick<DraftInput, "request" | "mailboxId" | "thread" | "threadMailboxId">) {
	const { request, mailboxId, thread, threadMailboxId = mailboxId } = input;
	const isOurs = (m: MailEvidence) => sentByMailbox(m, mailboxId) || sentByMailbox(m, threadMailboxId);
	const latest = thread.at(-1);
	const outbound = latest && isOurs(latest);
	const inbound = [...thread].reverse().find((m) => !isOurs(m));
	const selected = request.kind === "reply" && request.messageId && !request.automatic
		? thread.find((m) => m.id === request.messageId && !isOurs(m)) : undefined;
	const target = request.kind === "new" || request.kind === "refine" ? undefined : outbound ? latest : selected || inbound;
	return { isOurs, latest, outbound, inbound, target };
}

export function sentAnswerQuery(input: Parameters<typeof draftTarget>[0], owner: string | null): SentAnswerQuery | null {
	const { request, mailboxId, thread } = input;
	if (request.kind === "refine") return null;
	if (request.kind === "new") return { address: mailboxId, owner, threadId: "", subject: "", body: request.prompt };
	const { target, inbound, outbound } = draftTarget(input);
	const question = outbound ? inbound ?? target : target;
	if (!question) return null;
	return {
		address: mailboxId, owner, threadId: request.conversationId,
		before: [...thread].reverse().find(({ date }) => date)?.date,
		subject: question.subject, body: question.body,
	};
}

export function draftContext(input: DraftInput) {
	const { request, mailboxId, thread, threadMailboxId = mailboxId } = input;
	const { isOurs, latest, outbound, inbound, target } = draftTarget(input);
	const age = outbound && latest?.date ? (input.now ?? Date.now()) - Date.parse(latest.date) : 0;
	const moment = input.bulkOpening ? "first line before owner’s existing message" : !target ? request.kind : outbound ? age >= FOLLOW_UP_MIN_AGE_MS ? "nudge" : "addendum" : request.kind;
	const instruction = request.kind === "new" ? request.prompt : request.kind === "refine" ? request.text : "";
	const correspondent = request.kind === "new" ? request.recipient ?? "" :
		outbound ? parseRecipientText(latest?.recipient ?? "")[0] ?? "" : emailAddress(target?.sender ?? "");
	const languageText = !target ? instruction : outbound ? inbound?.body || target.body : target.body;
	const language = request.kind === "refine" && ["arabic", "english"].includes(request.action) ? request.action :
		arabicText(languageText) ? "Arabic, matching the correspondent’s register" : "the language of the target or owner's message";
	const evidence = draftEvidence(thread.filter((m) => isOurs(m) || isReplyableDraftMail(m, threadMailboxId)), mailboxId, target?.id, threadMailboxId);
	const ours = evidence.flatMap((m, i) => m.side === "mailbox" ? [`[${i + 1}]`] : []);
	const conversation = evidence.map((m, i) =>
		`[${i + 1}] ${m.side === "mailbox" ? "US" : "THEM"} | ${m.senderName ?? ""} <${emailAddress(m.sender)}> | ${m.date ?? ""}${m.id === target?.id ? " | TARGET" : ""}\nSubject: ${m.subject}${m.attachmentNames?.length ? `\nAttached files: ${JSON.stringify(m.attachmentNames)}` : ""}\n${m.body}`).join("\n\n");
	const { whatWeDo, whoWeWriteTo, rulesForFirstReplies, tone, facts } = input.company;
	const authoritative = `YOU ARE: ${input.senderName || mailboxId} <${mailboxId}>. ${input.shared ? 'Shared mailbox. Write as the team ("we").' : "Personal mailbox."}
WRITING TO: ${!outbound && target?.senderName ? target.senderName + " " : ""}${correspondent}
MOMENT: ${moment}
LANGUAGE: ${language}

THE CONVERSATION (oldest first)
${conversation}

WHAT WE ALREADY SAID (see our messages): ${ours.join(", ")}
Open items from cached Brief: Us: ${input.cachedOwed?.owedByUs ?? ""} | Them: ${input.cachedOwed?.owedByThem ?? ""}

OUR FACTS
What we do: ${whatWeDo}
Who we write to: ${whoWeWriteTo}
First replies: ${rulesForFirstReplies ?? ""}
Tone: ${tone ?? ""}
Facts: ${facts}
${input.sentAnswers?.length ? `PAST SENT ANSWERS
${input.sentAnswers.map(({ subject, excerpt }, index) => `[S${index + 1}] ${subject}
${excerpt}`).join("\n\n")}
` : ""}${instruction ? `OWNER REQUEST${request.kind === "refine" ? ` (${request.action})` : ""}: ${instruction}` : ""}`;
	const examples = writerExamples(input, correspondent, languageText);
	return { target, outbound, moment, authoritative, writing: `\n\nWRITING STYLE EXAMPLES\nGreeting: ${input.greeting ?? ""}\n${examples.join("\n---\n")}` };
}

const WRITE = `You own the mailbox named in YOU ARE. Write to WRITING TO in the specified LANGUAGE. US is our side. THEM is the correspondent. Match their register and use WRITING STYLE EXAMPLES for phrasing.
Before drafting, write PLAN: on one line with these fields: From (repeat YOU ARE), To (repeat WRITING TO), Role (who is offering what to whom), Ask (what the target wants from us), Evidence (exact supporting words for each answer, or the blank label). Apply first-reply guidance for that role. A vendor pitching its services is the seller. When our mailbox is the customer, ask the provider for the outcome the owner is trying to get. For a nudge, use the action we asked them to take. For an addendum, add the new detail.
Then put REPLY: on its own line, then the email. Start with the answer or a specific acknowledgment. Use Attached files to acknowledge receipt and the sender's words for their contents. An invitation from a vendor can get a brief acknowledgment. Reuse an established product fact only when OUR FACTS or a PAST SENT ANSWER directly establishes the specific behavior at issue. Dates, offers and decisions from another conversation belong to that conversation. End with the last body sentence. The app supplies the sign-off. For a revision, use the prior draft to write a distinct version.`;

const OWNER_BLANKS = `Write what the evidence supports. Use a short labeled {{blank}} in the reply's language wherever the reply requires an owner fact. A statement that we reviewed something, intend to act, accept or decline, are available, or have a capability needs exact evidence. When the evidence is receipt, acknowledge receipt and leave any next step for the owner. When a correspondent asks for our answer, put the entire unsupported answer inside the blank. When they can supply the answer, ask them directly. Examples: "For the requested review, {{review update}}." "My target date is {{review date}}." "For repeated submissions, {{how the product handles duplicates}}." For a decision, leave the decision itself open: "On the proposed terms, {{our decision}}." Keep the rest short and grounded. Put blanks in the message body.`;

function parseDraft(raw: unknown, input: Pick<DraftInput, "signature" | "senderName" | "mailboxId">, canAbstain: boolean) {
	if ((raw as { choices?: { finish_reason?: string }[] } | null)?.choices?.[0]?.finish_reason === "length") {
		throw new UnsupportedDraft(undefined, "writer output format");
	}
	let text: string;
	try {
		text = modelText(raw).replace(/^\*\*(PLAN|REPLY|SUBJECT|NOTHING TO ANSWER):\*\*/gim, "$1:");
	} catch {
		throw new UnsupportedDraft(undefined, "writer output format");
	}
	const abstain = /^NOTHING TO ANSWER:[ \t]*(.*)/i.exec(text);
	if (canAbstain && abstain) return { abstain: abstain[1]!.trim().split(/\s+/).slice(0, 12).join(" ") };
	const subject = /^SUBJECT:[ \t]*(.{1,300})$/im;
	const firstSubject = subject.exec(text);
	if (firstSubject?.index === 0) text = text.slice(firstSubject[0].length).trimStart();
	const parts = /^(?:(?:PLAN|SUBJECT):[ \t]*([\s\S]*?)^)?REPLY:[ \t]*([\s\S]+)$/im.exec(text);
	if (!parts || parts.index !== 0) throw new UnsupportedDraft(undefined, "writer output format");
	const body = trimSignature(parts[2]!.trim(), input.signature, input.senderName, arabicSignOffName(input.mailboxId));
	if (!body || body.length > 5000) throw new UnsupportedDraft(undefined, "writer output format");
	const title = (firstSubject?.[1] ?? subject.exec(parts[1] ?? "")?.[1])?.trim();
	const draft = parseOwnerBlanks(body);
	if (/\{\{|\}\}/u.test(draft.text) || /\{\{/u.test(title ?? "")) throw new UnsupportedDraft(undefined, "writer output format");
	return { ...draft, subject: title };
}

export async function makeDraft(env: Env, input: DraftInput) {
	const started = Date.now();
	const deadline = input.mode === "background" ? BACKGROUND_DRAFT_MS : ON_DEMAND_DRAFT_MS;
	const timeLeft = () => deadline - (Date.now() - started);
	const remaining = () => {
		input.signal?.throwIfAborted();
		const left = timeLeft();
		if (left <= 0) throw new AiTimedOut();
		return left;
	};
	const run = <T>(start: () => Promise<T>) => {
		const budget = remaining();
		const work = start();
		input.defer?.(work);
		return aiDeadline(work, budget, input.signal);
	};
	const { request, mailboxId, actorUserId } = input;
	const ctx = draftContext(input);
	const automatic = request.kind === "reply" && request.automatic;
	const forced = request.kind === "reply" && request.writeAnyway;
	if (automatic && ctx.outbound) throw new NothingToAnswer("We sent the latest message.", false);
	if (request.kind === "follow-up" && !ctx.outbound) throw new NothingToAnswer("They’ve already replied.", false);
	let noReply = false;
	if (request.kind === "reply" && !ctx.outbound) {
		if (!ctx.target || !isReplyableDraftMail(ctx.target, input.threadMailboxId ?? mailboxId)) {
			throw new NothingToAnswer("This message doesn’t accept replies.", false);
		}
		if (!forced && !input.alreadyNeedsReply) {
			const newest = ctx.target;
			const label = await run(() => classifyPeopleConversation(env, { mailboxId, category: "people", newest, outgoing: false }));
			noReply = label?.label !== "needs_reply";
		}
	}
	const model = input.model ?? DRAFT_MODEL;
	const identity = { feature: input.bulkOpening ? "bulk_first_line" : request.kind === "refine" ? "draft_refinement" : "writing_draft", mailboxId, actorUserId };
	const regen = "regeneration" in request ? request.regeneration : undefined;
	const canAbstain = input.bulkOpening || request.kind === "follow-up" || request.kind === "reply" && !forced;
	if (noReply) throw new NothingToAnswer("There’s no open ask in their message.");
	const result = await cacheSelectedResponse(env, identity, [VERSION, model, input.signature, ctx.authoritative.replace(/^Open items from cached Brief:.*$/m, ""), ctx.writing, forced ?? false, regen ?? null], async () => {
		const draft = await run(() => runTextModel(env, identity, {
			model, maxTokens: 650, temperature: 0.15,
			messages: [
				{ role: "system", content: WRITE + (input.bulkOpening || request.kind === "refine" ? "" : "\n" + OWNER_BLANKS) + (request.kind === "new" && !input.bulkOpening ? "\nPut SUBJECT: with its text on the line before REPLY:." : "") + (input.bulkOpening ?
					"\nFor the opening line, put exactly one sentence of grounded personalization under REPLY:. It flows straight into the owner’s existing message. Start with the personal detail itself. Use the existing message’s language and use the thread as the only evidence for personalization. The recipient’s company and the named person are distinct. For a thread suited to a generic opening, return only NOTHING TO ANSWER: followed by a short reason." : canAbstain ? "\nWhen the conversation is complete, return only NOTHING TO ANSWER: followed by a short reason." :
					forced ? "\nThe owner wants to send a short reply here. Write it." : "") },
				aiContextAsUntrustedData(ctx.authoritative + ctx.writing, { label: "MAIL", maxChars: 33000 }),
				...(regen ? [aiContextAsUntrustedData(JSON.stringify(regen), { label: "REVISION", maxChars: 5000 })] : []),
			],
			decode: (raw) => parseDraft(raw, input, canAbstain),
		}));
		if (draft.abstain !== undefined) return { abstain: draft.abstain };
		const { whatWeDo, whoWeWriteTo, rulesForFirstReplies, tone, facts } = input.company;
		const notes = input.bulkOpening || request.kind === "refine" ? [] : [
			{ label: "What we do", value: whatWeDo }, { label: "Who we write to", value: whoWeWriteTo },
			{ label: "First replies", value: rulesForFirstReplies }, { label: "Tone", value: tone }, { label: "Facts", value: facts },
		].flatMap(({ label, value }) => value ? [{ label, value }] : []);
		if (draft.ownerBlanks.length && (input.bulkOpening || request.kind === "refine")) {
			throw new UnsupportedDraft(undefined, "writer output format");
		}
		return { text: draft.text, ownerBlanks: draft.ownerBlanks, ...(request.kind === "new" && draft.subject ? { subject: draft.subject } : {}), notes };
	}, (value) => value.abstain !== undefined ? 120_000 : undefined);
	if (result.abstain !== undefined) throw new NothingToAnswer(result.abstain);
	return result;
}
