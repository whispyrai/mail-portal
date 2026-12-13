import { z } from "zod";
import { parseRecipientText } from "../../../shared/recipient-addresses.ts";
import { parseOwnerBlanks } from "../../../shared/owner-blanks.ts";
import { COMPANY_NOTE_FIELDS } from "../../../shared/company-notes.ts";
import type { SentAnswer, SentAnswerQuery } from "./sent-answers.ts";
import { Folders } from "../../../shared/folders.ts";
import type { Env } from "../../types.ts";
import { arabicSignOffName } from "../mailbox-signature-settings.ts";
import type { CompanyNotes } from "../prompts.ts";
import { aiContextAsUntrustedData } from "../ai-input-bounds.ts";
import { classifyPeopleConversation } from "./conversation.ts";
import { arabicSignedName, firstContactName, groundDraftClaims, plainDraftText, replyGreeting, shortenBlankLabels, stripDraftGreeting } from "./draft-format.ts";
import { arabicText, draftLanguage, draftLanguageMatches } from "./draft-language.ts";
import { emailAddress, isReplyFeedback, isReplyableDraftMail } from "./replyable-mail.ts";
import { aiDeadline, AiPaused, AiTimedOut, cacheSelectedResponse, modelText, runTextModel } from "./usage.ts";
import { GPT_OSS, QWEN } from "./model-rates.ts";
import type { SentWriting } from "./writing.ts";
import { asksForBudget, budgetFollowUpByWhatsApp, correctNudgeTiming, mailTimeReference, repeatsEarlierAsk } from "./draft-follow-up.ts";
import { whispyrQuarterlyQuote } from "./whispyr-pricing.ts";
import { FOLLOW_UP_MIN_AGE_MS } from "./follow-up.ts";

export const DRAFT_MODEL = QWEN;
const VERSION = 19;
export const BACKGROUND_DRAFT_MS = 60_000;

export type MailEvidence = { id: string; date?: string; authored?: boolean; sender: string; senderName?: string; subject: string; body: string; attachmentNames?: string[]; recipient?: string; folderId?: string; rawHeaders?: string | null };
const regeneration = { regeneration: z.object({ id: z.string().uuid(), previous: z.string().max(3600).optional() }).optional() };
const conversation = { conversationId: z.string().min(1).max(200), threadMailboxId: z.string().min(1).max(320).optional(), messageId: z.string().min(1).max(200).optional() };
export const draftSchema = z.discriminatedUnion("kind", [
	z.object({ ...regeneration, ...conversation, kind: z.literal("reply"), automatic: z.boolean().optional(), note: z.string().trim().max(2000).optional() }),
	z.object({ ...regeneration, ...conversation, kind: z.literal("follow-up") }),
	z.object({ ...regeneration, kind: z.literal("new"), prompt: z.string().trim().min(1).max(2000), recipient: z.string().max(320).optional() }),
	z.object({ kind: z.literal("refine"), action: z.enum(["shorter", "warmer", "more-formal", "arabic", "english"]), text: z.string().trim().min(1).max(5000) }),
]);
export type DraftRequest = z.infer<typeof draftSchema>;
export type DraftProgress = (text: string) => Promise<void>;
type DraftInput = {
	request: DraftRequest; mailboxId: string; actorUserId: string; shared: boolean; company: CompanyNotes;
	examples: SentWriting[]; sentAnswers?: SentAnswer[]; signature: string; greeting?: string; senderName?: string; thread: MailEvidence[];
	related?: MailEvidence[][];
	threadMailboxId?: string; now?: number; model?: string; signal?: AbortSignal;
	mode?: "background" | "on-demand";
	cachedOwed?: { owedByUs?: string | null; owedByThem?: string | null };
	alreadyNeedsReply?: boolean;
	bulkOpening?: boolean;
	defer?: (work: Promise<unknown>) => void;
	progress?: DraftProgress;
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

const CLOSING = /^(?:best(?: wishes| regards)?|(?:kind|warm) regards|regards|cheers|sincerely(?: yours)?|yours (?:truly|sincerely|faithfully)|all the best|with thanks|many thanks|thanks(?: again)?|thank you|مع (?:أطيب|اطيب|خالص|فائق) (?:التحيات|التحية|التقدير|الاحترام)|مع التحية|تحياتي|تحياتنا|أطيب التحيات|تحياتي لكم|دمت بخير|شكراً|شكرًا|شكرا|جزاكم الله خيراً|cordialement|bien cordialement|bien à vous|salutations distinguées|atentamente|saludos(?: cordiales)?|un saludo|cordiali saluti|mit freundlichen grüßen|beste grüße|com os melhores cumprimentos|atenciosamente|よろしくお願いいたします|敬具|此致|敬礼|감사합니다)[,،.:!。！]*$/iu;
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
	for (const line of footer) {
		const team = /^the (.+) team$/iu.exec(line)?.[1];
		if (team) names.add(`فريق ${team}`);
	}
	let end = lines.length;
	for (let i = lines.length - 1; i > 0; i--) {
		const line = lines[i]!.trim();
		if (!line) continue;
		const tail = lines.slice(i, end).filter((part) => part.trim());
		const footerTail = footer.slice(-tail.length);
		if (footerTail.length === tail.length && tail.every((part, index) => key(part) === footerTail[index])) {
			end = i;
		} else if (tail.length === 1 && (/^(?:mailto:)?<?[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+>?$/iu.test(line) || names.has(key(line)))) {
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
	const received = [...thread].reverse().filter((m) => !isOurs(m));
	const inbound = received.find((m) => !isReplyFeedback(m)) ?? received[0];
	const selected = request.kind === "reply" && request.messageId && !request.automatic
		? received.find((m) => m.id === request.messageId && (!isReplyFeedback(m) || m === inbound)) : undefined;
	const target = request.kind === "new" || request.kind === "refine" ? undefined : selected ?? (outbound ? latest : inbound);
	return { isOurs, latest, outbound, inbound, target };
}

export function sentAnswerQuery(input: Parameters<typeof draftTarget>[0], owner: string | null): SentAnswerQuery | null {
	const { request, mailboxId, thread } = input;
	if (request.kind === "refine") return null;
	if (request.kind === "new") return { address: mailboxId, owner, threadId: "", subject: "", body: request.prompt };
	const { target, inbound, outbound } = draftTarget(input);
	const question = outbound && target === thread.at(-1) ? inbound ?? target : target;
	if (!question) return null;
	return {
		address: mailboxId, owner, threadId: request.conversationId,
		before: [...thread].reverse().find(({ date }) => date)?.date,
		subject: question.subject, body: question.body,
	};
}

function walkthroughOptions(now: number, language: string) {
	const formatter = new Intl.DateTimeFormat(language === "Arabic" ? "ar-EG-u-nu-latn" : "en-GB", {
		timeZone: "Africa/Cairo", weekday: "long", day: "numeric", month: "long",
	});
	const options: string[] = [];
	const utcDay = Math.floor(now / 86_400_000) * 86_400_000;
	for (let day = 1; options.length < 2; day++) {
		const date = new Date(utcDay + day * 86_400_000);
		if ([5, 6].includes(date.getUTCDay())) continue;
		options.push(`${formatter.format(date)}, ${options.length === 0 ? "11:00" : "14:00"}`);
	}
	return `${options.join(" / ")} (${language === "Arabic" ? "بتوقيت القاهرة" : "Cairo time"})`;
}

export function draftContext(input: DraftInput) {
	const { request, mailboxId, thread, threadMailboxId = mailboxId } = input;
	const { isOurs, latest, outbound, inbound, target } = draftTarget(input);
	const age = outbound && latest?.date ? (input.now ?? Date.now()) - Date.parse(latest.date) : 0;
	const followingSent = Boolean(outbound && target === latest);
	const moment = input.bulkOpening ? "first line before owner’s existing message" : !target ? request.kind : followingSent ? request.kind === "follow-up" || age >= FOLLOW_UP_MIN_AGE_MS ? "nudge" : "addendum" : request.kind;
	const instruction = request.kind === "new" ? request.prompt : request.kind === "refine" ? request.text : request.kind === "reply" ? request.note ?? "" : "";
	const correspondent = request.kind === "new" ? request.recipient ?? "" :
		followingSent ? parseRecipientText(latest?.recipient ?? "")[0] ?? "" : emailAddress(target?.sender ?? "");
	const accountTerms = "(?:(?:next|upcoming|current|new|old|default|previous) )?(?:account|billing|card|payment method|plan|renewal|subscription)";
	const writingAsCustomer = /^(?:support|help|helpdesk)(?:[-+.@]|$)/iu.test(correspondent) &&
		thread.some((mail) => isOurs(mail) && new RegExp(`\\b(?:my|our) ${accountTerms}\\b`, "iu").test(mail.body));
	const supportClosed = writingAsCustomer && (
		Boolean(latest && isReplyFeedback(latest) && target !== latest) ||
		/\b(?:clos(?:e|ing) (?:this|the (?:ticket|case)) (?:out|here)|(?:ticket|case) (?:is|has been) closed)\b/iu.test(target?.body ?? "")
	);
	const source = followingSent ? inbound ?? target : target;
	const languageText = source?.body.trim() || source?.subject || instruction;
	const language = request.kind === "refine" && request.action === "arabic" ? "Arabic" :
		request.kind === "refine" && request.action === "english" ? "English" :
		draftLanguage(languageText, request.kind === "refine" ? "" : instruction);
	const threadGreetings = thread.filter(isOurs).map((mail) => ({ id: mail.id, subject: mail.subject, recipients: mail.recipient ?? "", body: mail.body }));
	const samePerson = (example: SentWriting) => parseRecipientText(example.recipients).includes(correspondent);
	const contactMail = [...thread].reverse().find((mail) => !isOurs(mail) && emailAddress(mail.sender) === correspondent);
	const display = contactMail?.senderName || contactMail?.sender.match(/^([^<>]+)<[^<>]+>\s*$/u)?.[1];
	const name = firstContactName(correspondent, display);
	const signedArabic = language === "Arabic" && contactMail && arabicSignedName(contactMail.body);
	const firstName = name && (signedArabic ? signedArabic.split(/\s+/u)[0] : name);
	const isArabic = language === "Arabic";
	const greeting = firstName && (language === "English" || isArabic)
		? replyGreeting([...threadGreetings, ...input.examples].filter(samePerson), isArabic) ??
			replyGreeting(input.examples, isArabic, input.greeting) ?? (isArabic ? "أهلاً" : "Hi") : undefined;
	const salutation = greeting ? `${greeting} ${firstName}${isArabic ? "،" : ","}`
		: correspondent && (language === "English" || isArabic) ? isArabic ? "مرحباً،" : "Hello," : "";

	const evidence = draftEvidence(thread.filter((m) => m.id === target?.id || isOurs(m) || isReplyableDraftMail(m)), mailboxId, target?.id, threadMailboxId);
	const ours = evidence.flatMap((m, i) => m.side === "mailbox" ? [`[${i + 1}]`] : []);
	const unanswered = moment === "nudge" ? evidence.findIndex((m) => m.id === latest?.id) + 1 : 0;
	const conversation = evidence.map((m, i) =>
		`[${i + 1}] ${m.side === "mailbox" ? "US" : "THEM"} | ${m.senderName ?? ""} <${emailAddress(m.sender)}> | ${m.date ?? ""}${m.id === target?.id ? " | TARGET" : ""}\nSubject: ${m.subject}${m.attachmentNames?.length ? `\nAttached files: ${JSON.stringify(m.attachmentNames)}` : ""}\n${m.body}`).join("\n\n");
	const reference = moment === "nudge" ? mailTimeReference(target?.date, input.now ?? Date.now(), language, true) : undefined;
	const { whatWeDo, whoWeWriteTo, rulesForFirstReplies, tone, facts } = input.company;
	const quote = whispyrQuarterlyQuote(facts, `${target?.subject ?? ""} ${target?.body ?? ""}`);
	const walkthrough = quote || (/\b(?:demo|walkthrough)\b/iu.test(rulesForFirstReplies ?? "") &&
		/\b(?:demo|walkthrough|pric\w*|per seat)\b|(?:السعر|الأسعار|ديمو)/iu.test(target?.body ?? ""))
		? walkthroughOptions(input.now ?? Date.now(), language) : undefined;
	const authoritative = `YOU ARE: ${input.senderName || mailboxId} <${mailboxId}>. ${input.shared ? 'Shared mailbox. Write as the team ("we").' : "Personal mailbox."}
WRITING TO: ${!followingSent && target?.senderName ? target.senderName + " " : ""}${correspondent}
${writingAsCustomer ? "ROLE: We own the account and are writing to our vendor’s support team. Acknowledge their latest answer about my account or our account. Carry forward the account decisions we already made.\n" : ""}${supportClosed ? "SUPPORT THREAD CLOSED: Thank them for the specific answer they gave, in the first person. One sentence is enough.\n" : ""}MOMENT: ${moment}${unanswered ? `\nBUILDS ON: [${unanswered}], our latest message, still waiting for their answer` : ""}
${moment === "nudge" && asksForBudget(target?.body ?? "") ? `OPEN QUESTION: the recipient’s budget. Name the budget directly${isArabic ? " as الميزانية" : ""} and make it easy to share an estimate.\n` : ""}LANGUAGE: ${language}

COMPANY NOTES (apply first)
What we do: ${whatWeDo}
Who we write to: ${whoWeWriteTo}
First replies: ${rulesForFirstReplies ?? ""}
Tone: ${tone ?? ""}
Facts: ${facts}
${quote ? `\nCURRENT QUARTERLY QUOTE (when company notes call for sharing pricing): ${quote}` : ""}
${walkthrough ? `\nTENTATIVE WALKTHROUGH OPTIONS (offer as choices when appropriate): ${walkthrough}` : ""}

THE CONVERSATION (oldest first)
${conversation}

WHAT WE ALREADY SAID (see our messages): ${ours.join(", ")}
Open items from cached Brief: Us: ${input.cachedOwed?.owedByUs ?? ""} | Them: ${input.cachedOwed?.owedByThem ?? ""}

${input.related?.length ? `OTHER THREADS WITH THIS PERSON (most recent messages; use to reconcile earlier replies)
${input.related.map((related) => related.map((mail) => `${isOurs(mail) ? "US" : "THEM"} | ${mail.date ?? ""} | ${mail.subject.slice(0, 180)}\n${mail.body.slice(0, 650)}`).join("\n")).join("\n---\n")}
` : ""}
${input.sentAnswers?.length ? `PAST SENT ANSWERS
${input.sentAnswers.map(({ subject, excerpt }, index) => `[S${index + 1}] ${subject}
${excerpt}`).join("\n\n")}
` : ""}${instruction ? `OWNER REQUEST${request.kind === "refine" ? ` (${request.action})` : ""}: ${instruction}` : ""}`;
	const examples = writerExamples(input, correspondent, languageText).map(stripDraftGreeting).filter(Boolean);
	const lengths = examples.filter((body) => draftLanguage(body) === language)
		.map((body) => body.trim().split(/\s+/u).length).sort((a, b) => a - b);
	const typicalWords = lengths[Math.floor(lengths.length / 2)];
	return { target, outbound, moment, language, salutation, reference, supportClosed,
		customerRoleConflict: writingAsCustomer ? new RegExp(`\\byour ${accountTerms}\\b`, "iu") : undefined, authoritative,
		writing: `\n\nWRITING STYLE EXAMPLES${typicalWords ? ` (typical sent body: ${typicalWords} words)` : ""}\n${examples.join("\n---\n")}` };
}

const WRITE = `Write the email body as YOU ARE to WRITING TO in the specified LANGUAGE. US is our side. THEM is the correspondent. Use the owner's sent examples for rhythm, word choice and length. Write the shortest plain reply that does the job. Give a one-sentence answer or specific thanks when that is enough. Add detail only when the recipient needs it. Lead with the reply to this person. Open with the topic or a natural acknowledgment. Apply COMPANY NOTES first to decide what to offer, answer, or save for a conversation. When the notes call for a price and the current quote applies, give both the rate per user per month and the quarter total for each plan. When offering a walkthrough, ask which of the tentative times suits the recipient. Resolve the writer's role before composing: a vendor pitching us is the seller; owners asking a vendor for help are its customers.
Use PLAN: on one line. Identify the target's concrete ask, our role, and the exact evidence or owner blank for each answer. Use REPLY: on its own line, then plain-text body sentences only. The app supplies the greeting and sign-off. Start with body prose, which can run to one sentence. Start with the answer or a specific acknowledgment. Acknowledge an attachment when its receipt is the point of the reply. Its filename comes from Attached files. For a brief invitation acknowledgment, thank them for the specific invitation and stop there. A nudge follows an outstanding action we asked them to take. Check OTHER THREADS for a later response to that same action. A nudge names the actual open question or decision in BUILDS ON, then offers one easier way to answer it. Carry forward the recipient’s concrete criteria and deadlines when they affect the next step. A yes-or-no choice, a choice between two known options, or an offer to talk makes replying easier. Use figures and options established in the conversation or company facts. An addendum adds the new detail. For a revision, use the prior draft to write a distinct version.
Company facts and past sent answers are the sources for product behavior. For a product question, check the exact behavior asked about. Quote the exact supporting words in PLAN or write its owner blank label there. A general capability leaves the detailed behavior open. Use the thread for the correspondent's question and for decisions or details explicitly confirmed in that conversation. A request to send, review or deliver something describes what they want. A completed action, an accepted invitation, a chosen price, or a delivery date needs a US message confirming that exact action. In support threads, acknowledge the specific answer already on record and ask for the next action on the part still open. Use the whole conversation to resolve already answered details before deciding what to ask. Keep a conditional choice conditional. When the correspondent offers a refund, cancellation, or other account change, ask the relevant question or state the decision already recorded in US messages. For an event or production proposal, name its specific offer and make the next step fit what we have agreed. Treat prior offers, dates and decisions as specific to their conversation.`;

const OWNER_BLANKS = `Use a short labeled {{blank}} in the reply's language for an answer only the owner can supply. Put the complete missing answer in that blank, including any unsupported product behavior. Group closely related owner details into one blank that fits the sentence. In an Arabic reply each blank has an Arabic label, such as {{طريقة توجيه العملاء}}. Aim for two to six words per label. Ask the correspondent directly for details they can supply. Example for a duplicate-handling question: "For repeated submissions, {{how the product handles duplicates}}." For the same question in Egyptian Arabic: "في حالة تسجيل نفس العميل، {{طريقة التعامل مع العملاء المكررين}}." Example for a vendor sending an attachment: "Thanks for sending the revised deck." Describe tentative meeting times as options for the recipient to consider. Confirmed commitments and completed work require exact evidence or an owner blank. Keep the reply as short as the target's actual ask allows.`;

function replyLabels(text: string) {
	return text.replace(/^\*\*(PLAN|REPLY|SUBJECT|NOTHING TO ANSWER):\*\*/gim, "$1:")
		.replace(/^(PLAN|REPLY|SUBJECT)[ \t]*$/gim, "$1:");
}

function parseDraft(raw: unknown, input: Pick<DraftInput, "signature" | "senderName" | "mailboxId" | "company" | "sentAnswers">, canAbstain: boolean, language: ReturnType<typeof draftLanguage>, salutation: string, bodyOnly: boolean, grounding: boolean, time?: ReturnType<typeof mailTimeReference>) {
	if ((raw as { choices?: { finish_reason?: string }[] } | null)?.choices?.[0]?.finish_reason === "length") {
		throw new UnsupportedDraft(undefined, "writer output format");
	}
	let text: string;
	try {
		// A label may come bold, or alone on its line without its colon.
		text = replyLabels(modelText(raw));
	} catch {
		throw new UnsupportedDraft(undefined, "writer output format");
	}
	const abstain = /^(?:NOTHING TO ANSWER:[ \t]*(.*))$/im.exec(text);
	if (abstain) {
		if (canAbstain) return { abstain: abstain[1]!.trim().split(/\s+/).slice(0, 12).join(" ") };
		throw new UnsupportedDraft(undefined, "writer output format");
	}
	const subject = /^SUBJECT:[ \t]*(.{1,300})$/im;
	const firstSubject = subject.exec(text);
	if (firstSubject?.index === 0) text = text.slice(firstSubject[0].length).trimStart();
	const parts = /^(?:(?:PLAN|SUBJECT):[ \t]*([\s\S]*?)^)?REPLY:[ \t]*([\s\S]+)$/im.exec(text);
	if (!parts || parts.index !== 0) throw new UnsupportedDraft(undefined, "writer output format");
	const plain = plainDraftText(parts[2]!);
	const normalized = bodyOnly ? plain : trimSignature(stripDraftGreeting(plain), input.signature, input.senderName, arabicSignOffName(input.mailboxId), input.mailboxId.split("@")[0]);
	const sources = [input.company.whatWeDo, input.company.facts, input.company.rulesForFirstReplies,
		...(input.sentAnswers ?? []).map(({ excerpt }) => excerpt)].filter(Boolean).join("\n");
	const grounded = grounding ? groundDraftClaims(normalized, sources, language === "Arabic") : normalized;
	const body = time ? correctNudgeTiming(grounded, time, language) : grounded;
	if (!body || body.length > 5000) throw new UnsupportedDraft(undefined, "writer output format");
	const title = plainDraftText(firstSubject?.[1] ?? subject.exec(parts[1] ?? "")?.[1] ?? "");
	if (!draftLanguageMatches(body, language)) throw new UnsupportedDraft(undefined, "writer output language");
	const draft = parseOwnerBlanks(shortenBlankLabels(salutation ? `${salutation}\n\n${body}` : body));
	if (language === "Arabic" && draft.ownerBlanks.some(({ label }) => !arabicText(label))) {
		throw new UnsupportedDraft(undefined, "writer output language");
	}
	if (/\{\{|\}\}/u.test(draft.text) || /\{\{/u.test(title ?? "")) throw new UnsupportedDraft(undefined, "writer output format");
	return { ...draft, subject: title };
}

export async function makeDraft(env: Env, input: DraftInput) {
	const started = Date.now();
	const background = input.mode === "background";
	const remaining = () => {
		input.signal?.throwIfAborted();
		const left = BACKGROUND_DRAFT_MS - (Date.now() - started);
		if (left <= 0) throw new AiTimedOut();
		return left;
	};
	const run = async <T>(start: () => Promise<T>) => {
		input.signal?.throwIfAborted();
		const budget = background ? remaining() : undefined;
		const work = start();
		input.defer?.(work);
		const result = await (budget === undefined ? work : aiDeadline(work, budget, input.signal));
		input.signal?.throwIfAborted();
		return result;
	};
	const { request, mailboxId, actorUserId } = input;
	const ctx = draftContext(input);
	const automatic = request.kind === "reply" && request.automatic;
	const needsOpenAsk = request.kind === "reply" && (automatic || background);
	if (automatic && ctx.outbound) throw new NothingToAnswer("We sent the latest message.", false);
	if (background && request.kind === "follow-up" && !ctx.outbound) throw new NothingToAnswer("They’ve already replied.", false);
	let noReply = false;
	if (needsOpenAsk && (!ctx.outbound || ctx.target !== input.thread.at(-1))) {
		if (!ctx.target || !isReplyableDraftMail(ctx.target, input.threadMailboxId ?? mailboxId)) {
			throw new NothingToAnswer("This message doesn’t accept replies.", false);
		}
		if (!input.alreadyNeedsReply) {
			const newest = ctx.target;
			const label = await run(() => classifyPeopleConversation(env, { mailboxId, category: "people", newest, outgoing: false }));
			noReply = label?.label !== "needs_reply";
		}
	}
	const model = input.model ?? DRAFT_MODEL;
	const identity = { feature: input.bulkOpening ? "bulk_first_line" : request.kind === "refine" ? "draft_refinement" : "writing_draft", mailboxId, actorUserId };
	const regen = "regeneration" in request ? request.regeneration : undefined;
	const canAbstain = input.bulkOpening || needsOpenAsk || (background && request.kind === "follow-up");
	if (noReply) throw new NothingToAnswer("There’s no open ask in their message.");
	const result = await cacheSelectedResponse(env, identity, [VERSION, model, input.signature, ctx.salutation, canAbstain, ctx.authoritative.replace(/^Open items from cached Brief:.*$/m, ""), ctx.writing, regen ?? null], async () => {
		let preview = "";
		const write = async (retry: boolean, repeated = false) => {
			if (retry && preview) {
				preview = "";
				await input.progress?.("");
			}
			let instructions = WRITE;
			if (!input.bulkOpening && request.kind !== "refine") instructions += "\n" + OWNER_BLANKS;
			if (request.kind === "new" && !input.bulkOpening) instructions += "\nPut SUBJECT: with its text on the line before REPLY:.";
			if (input.bulkOpening) {
				instructions += "\nPut exactly one sentence of grounded personalization under REPLY:. It flows straight into the owner’s existing message. Start with the personal detail itself. Use the existing message’s language and use the thread as the only evidence for personalization. The recipient’s company and the named person are distinct. For a thread suited to a generic opening, return only NOTHING TO ANSWER: followed by a short reason.";
			} else if (canAbstain) {
				instructions += "\nWrite a reply when it moves a real conversation forward. For a delivery test, an informational notice or invitation handled elsewhere, an irrelevant pitch, or a completed conversation, return only NOTHING TO ANSWER: followed by a short reason.";
			} else {
				instructions += "\nWrite the most useful short email for the owner to send now. Use PLAN: followed by REPLY: and the outward-facing draft.";
			}
			if (retry) instructions += `\nStart a fresh attempt. Write the entire reply in ${ctx.language} with the specified labels.`;
			if (repeated) instructions += "\nThe ALREADY SENT excerpt is the question they already have. Name the topic from that message, then offer a different, easier action in one sentence.";
			const context = `${repeated ? `ALREADY SENT (verbatim):\n${ctx.target?.body.slice(0, 2500)}\n\n` : ""}${ctx.authoritative}${ctx.writing}${regen ? `\n\nPREVIOUS DRAFT FOR REVISION:\n${regen.previous ?? ""}` : ""}`;
			const messages = [{ role: "system" as const, content: instructions }, aiContextAsUntrustedData(context, { label: "MAIL", maxChars: 36_000 })];
			return run(() => runTextModel(env, identity, {
				model: retry ? (model === GPT_OSS ? QWEN : GPT_OSS) : model,
				signal: input.signal,
				progress: input.progress && (async (raw) => {
					const reply = /^REPLY:[ \t]*([\s\S]*)$/im.exec(replyLabels(raw))?.[1]?.trim();
					if (!reply) return;
					const body = request.kind === "refine" ? reply : stripDraftGreeting(reply);
					if (!body) return;
					const text = [request.kind === "refine" ? "" : ctx.salutation, body].filter(Boolean).join("\n\n");
					if (text === preview) return;
					preview = text;
					await input.progress?.(text);
				}),
				maxTokens: 650, temperature: retry ? 0.25 : 0.15, messages,
				cacheVersion: regen ? [messages, regen.id] : undefined,
				decode: (raw) => {
					const draft = parseDraft(raw, input, canAbstain, ctx.language,
						input.bulkOpening || request.kind === "refine" ? "" : ctx.salutation, request.kind === "refine", !input.bulkOpening && request.kind !== "refine", ctx.moment === "nudge" ? ctx.reference : undefined);
					if ("ownerBlanks" in draft && draft.ownerBlanks.length && (input.bulkOpening || request.kind === "refine")) {
						throw new UnsupportedDraft(undefined, "writer output format");
					}
					if ("text" in draft && ctx.customerRoleConflict?.test(draft.text)) {
						throw new UnsupportedDraft(undefined, "writer role");
					}
					if (ctx.supportClosed && "text" in draft && /[?؟]|\b(?:please confirm|confirm whether)\b/iu.test(draft.text)) {
						throw new UnsupportedDraft(undefined, "writer reopened resolved support");
					}
					return draft;
				},
			}));
		};
		const sent = ctx.moment === "nudge" ? ctx.target?.body : undefined;
		const repeats = (value: Awaited<ReturnType<typeof write>>) => Boolean(sent && "text" in value && repeatsEarlierAsk(value.text, sent));
		const first = await write(false).catch((error: unknown) => {
			if (error instanceof AiPaused || input.signal?.aborted) throw error;
			return null;
		});
		const draft = first && !repeats(first) ? first : await write(true, Boolean(sent)).catch((error: unknown) => {
			if (error instanceof AiPaused || error instanceof UnsupportedDraft || input.signal?.aborted) throw error;
			throw new UnsupportedDraft(undefined, "writer unavailable");
		});
		if (!repeats(draft)) return draftResult(draft);
		const easier = budgetFollowUpByWhatsApp(sent ?? "", input.company.facts, ctx.language);
		if (!easier) throw new UnsupportedDraft("Couldn’t write a fresh follow-up. Try again.");
		return draftResult({ ...parseOwnerBlanks([ctx.salutation, easier].filter(Boolean).join("\n\n")), subject: "" });
	}, (value) => value.abstain !== undefined ? 120_000 : undefined);
	if (result.abstain !== undefined) throw new NothingToAnswer(result.abstain);
	return result;

	function draftResult(draft: ReturnType<typeof parseDraft>) {
		if (draft.abstain !== undefined) return { abstain: draft.abstain };
		const notes = input.bulkOpening || request.kind === "refine" ? [] : COMPANY_NOTE_FIELDS.flatMap(([field, label]) => {
			const value = input.company[field];
			return value ? [{ label, value }] : [];
		});
		return { text: draft.text, ownerBlanks: draft.ownerBlanks, ...(request.kind === "new" && draft.subject ? { subject: draft.subject } : {}), notes };
	}
}
