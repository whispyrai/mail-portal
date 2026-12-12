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
import { groundDraftClaims, plainDraftText, replyGreeting, shortenBlankLabels, stripDraftGreeting } from "./draft-format.ts";
import { arabicText, draftLanguage, draftLanguageMatches } from "./draft-language.ts";
import { emailAddress, isReplyableDraftMail } from "./replyable-mail.ts";
import { aiDeadline, AiPaused, AiTimedOut, cacheSelectedResponse, modelText, runTextModel } from "./usage.ts";
import { QWEN } from "./model-rates.ts";
import type { SentWriting } from "./writing.ts";
import { FOLLOW_UP_MIN_AGE_MS } from "./follow-up.ts";

export const DRAFT_MODEL = QWEN;
const VERSION = 12;
export const ON_DEMAND_DRAFT_MS = 25_000;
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
	const inbound = [...thread].reverse().find((m) => !isOurs(m));
	const selected = request.kind === "reply" && request.messageId && !request.automatic
		? thread.find((m) => m.id === request.messageId && !isOurs(m)) : undefined;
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

export function draftContext(input: DraftInput) {
	const { request, mailboxId, thread, threadMailboxId = mailboxId } = input;
	const { isOurs, latest, outbound, inbound, target } = draftTarget(input);
	const age = outbound && latest?.date ? (input.now ?? Date.now()) - Date.parse(latest.date) : 0;
	const followingSent = Boolean(outbound && target === latest);
	const moment = input.bulkOpening ? "first line before owner’s existing message" : !target ? request.kind : followingSent ? age >= FOLLOW_UP_MIN_AGE_MS ? "nudge" : "addendum" : request.kind;
	const instruction = request.kind === "new" ? request.prompt : request.kind === "refine" ? request.text : request.kind === "reply" ? request.note ?? "" : "";
	const correspondent = request.kind === "new" ? request.recipient ?? "" :
		followingSent ? parseRecipientText(latest?.recipient ?? "")[0] ?? "" : emailAddress(target?.sender ?? "");
	const source = followingSent ? inbound ?? target : target;
	const languageText = source?.body.trim() || source?.subject || instruction;
	const language = request.kind === "refine" && request.action === "arabic" ? "Arabic" :
		request.kind === "refine" && request.action === "english" ? "English" :
		draftLanguage(languageText, request.kind === "refine" ? "" : instruction);
	const threadGreetings = thread.filter(isOurs).map((mail) => ({ id: mail.id, subject: mail.subject, recipients: mail.recipient ?? "", body: mail.body }));
	const samePerson = (example: SentWriting) => parseRecipientText(example.recipients).includes(correspondent);
	const name = (followingSent ? inbound?.senderName ?? "" : target?.senderName ?? "").trim().split(/\s+/u)[0];
	const greeting = language === "English" || language === "Arabic"
		? replyGreeting([...threadGreetings, ...input.examples].filter(samePerson), language === "Arabic") ??
			replyGreeting(input.examples, language === "Arabic", input.greeting) ?? (name ? language === "Arabic" ? "أهلاً" : "Hi" : undefined) : undefined;
	const salutation = greeting ? `${greeting}${name ? ` ${name}` : ""}${language === "Arabic" ? "،" : ","}` : "";
	const evidence = draftEvidence(thread.filter((m) => m.id === target?.id || isOurs(m) || isReplyableDraftMail(m, threadMailboxId)), mailboxId, target?.id, threadMailboxId);
	const ours = evidence.flatMap((m, i) => m.side === "mailbox" ? [`[${i + 1}]`] : []);
	const unanswered = moment === "nudge" ? evidence.findIndex((m) => m.id === latest?.id) + 1 : 0;
	const conversation = evidence.map((m, i) =>
		`[${i + 1}] ${m.side === "mailbox" ? "US" : "THEM"} | ${m.senderName ?? ""} <${emailAddress(m.sender)}> | ${m.date ?? ""}${m.id === target?.id ? " | TARGET" : ""}\nSubject: ${m.subject}${m.attachmentNames?.length ? `\nAttached files: ${JSON.stringify(m.attachmentNames)}` : ""}\n${m.body}`).join("\n\n");
	const { whatWeDo, whoWeWriteTo, rulesForFirstReplies, tone, facts } = input.company;
	const authoritative = `YOU ARE: ${input.senderName || mailboxId} <${mailboxId}>. ${input.shared ? 'Shared mailbox. Write as the team ("we").' : "Personal mailbox."}
WRITING TO: ${!followingSent && target?.senderName ? target.senderName + " " : ""}${correspondent}
MOMENT: ${moment}${unanswered ? `\nBUILDS ON: [${unanswered}], our latest message, still waiting for their answer` : ""}
LANGUAGE: ${language}

THE CONVERSATION (oldest first)
${conversation}

WHAT WE ALREADY SAID (see our messages): ${ours.join(", ")}
Open items from cached Brief: Us: ${input.cachedOwed?.owedByUs ?? ""} | Them: ${input.cachedOwed?.owedByThem ?? ""}

${input.related?.length ? `OTHER THREADS WITH THIS PERSON (most recent messages; use to reconcile earlier replies)
${input.related.map((related) => related.map((mail) => `${isOurs(mail) ? "US" : "THEM"} | ${mail.date ?? ""} | ${mail.subject.slice(0, 180)}\n${mail.body.slice(0, 650)}`).join("\n")).join("\n---\n")}
` : ""}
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
	return { target, outbound, moment, language, salutation, authoritative, writing: `\n\nWRITING STYLE EXAMPLES\n${examples.map(stripDraftGreeting).join("\n---\n")}` };
}

const WRITE = `Write the email body as YOU ARE to WRITING TO in the specified LANGUAGE. US is our side. THEM is the correspondent. Match the style examples for phrasing. Resolve the writer's role before composing: a vendor pitching us is the seller; owners asking a vendor for help are its customers.
Use PLAN: on one line. Identify the target's concrete ask, our role, and the exact evidence or owner blank for each answer. Use REPLY: on its own line, then plain-text body sentences only. The app supplies the greeting and sign-off. Start with body prose, which can run to one sentence. Start with the answer or a specific acknowledgment. Acknowledge actual attachments using their filenames. One acknowledgment is enough when it completes the reply. A nudge follows an outstanding action we asked them to take. Check OTHER THREADS for a later response to that same action. A nudge builds on the message in BUILDS ON: it refers back to our ask in a few words and adds one new, easier way forward, such as two or three options to choose from, a short call, or what we will send once they answer. An addendum adds the new detail. For a revision, use the prior draft to write a distinct version.
Company facts and past sent answers are the sources for product behavior. For a product question, check the exact behavior asked about. Quote the exact supporting words in PLAN or write its owner blank label there. A general capability leaves the detailed behavior open. Use the thread for the correspondent's question and for decisions or details explicitly confirmed in that conversation. A request to send, review or deliver something describes what they want. A completed action or a delivery date needs our explicit confirmation. Treat prior offers, dates and decisions as specific to their conversation.`;

const OWNER_BLANKS = `Use a short labeled {{blank}} in the reply's language for an answer only the owner can supply. Put the complete missing answer in that blank, including any unsupported product behavior. Use one blank per necessary answer. Aim for two to six words per label. Ask the correspondent directly for details they can supply. Example for a duplicate-handling question: "For repeated submissions, {{how the product handles duplicates}}." Example for a vendor sending an attachment: "Thanks for sending the revised deck." Commitments, completed work and availability require exact evidence or an owner blank. Keep the reply as short as the target's actual ask allows.`;

function parseDraft(raw: unknown, input: Pick<DraftInput, "signature" | "senderName" | "mailboxId" | "company" | "sentAnswers">, canAbstain: boolean, language: ReturnType<typeof draftLanguage>, salutation: string, bodyOnly: boolean, grounding: boolean) {
	if ((raw as { choices?: { finish_reason?: string }[] } | null)?.choices?.[0]?.finish_reason === "length") {
		throw new UnsupportedDraft(undefined, "writer output format");
	}
	let text: string;
	try {
		// A label may come bold, or alone on its line without its colon.
		text = modelText(raw).replace(/^\*\*(PLAN|REPLY|SUBJECT|NOTHING TO ANSWER):\*\*/gim, "$1:").replace(/^(PLAN|REPLY|SUBJECT)[ \t]*$/gm, "$1:");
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
	const plain = plainDraftText(parts[2]!);
	const normalized = bodyOnly ? plain : trimSignature(stripDraftGreeting(plain), input.signature, input.senderName, arabicSignOffName(input.mailboxId), input.mailboxId.split("@")[0]);
	const sources = [input.company.whatWeDo, input.company.facts, input.company.rulesForFirstReplies,
		...(input.sentAnswers ?? []).map(({ excerpt }) => excerpt)].filter(Boolean).join("\n");
	const body = grounding ? groundDraftClaims(normalized, sources) : normalized;
	if (!body || body.length > 5000) throw new UnsupportedDraft(undefined, "writer output format");
	const title = plainDraftText(firstSubject?.[1] ?? subject.exec(parts[1] ?? "")?.[1] ?? "");
	if (!draftLanguageMatches(body, language)) throw new UnsupportedDraft(undefined, "writer output language");
	const draft = parseOwnerBlanks(shortenBlankLabels(salutation ? `${salutation}\n\n${body}` : body));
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
	if (automatic && ctx.outbound) throw new NothingToAnswer("We sent the latest message.", false);
	if (request.kind === "follow-up" && !ctx.outbound) throw new NothingToAnswer("They’ve already replied.", false);
	let noReply = false;
	if (request.kind === "reply" && (!ctx.outbound || ctx.target !== input.thread.at(-1))) {
		if (!ctx.target || (automatic && !isReplyableDraftMail(ctx.target, input.threadMailboxId ?? mailboxId))) {
			throw new NothingToAnswer("This message doesn’t accept replies.", false);
		}
		if (automatic && !input.alreadyNeedsReply) {
			const newest = ctx.target;
			const label = await run(() => classifyPeopleConversation(env, { mailboxId, category: "people", newest, outgoing: false }));
			noReply = label?.label !== "needs_reply";
		}
	}
	const model = input.model ?? DRAFT_MODEL;
	const identity = { feature: input.bulkOpening ? "bulk_first_line" : request.kind === "refine" ? "draft_refinement" : "writing_draft", mailboxId, actorUserId };
	const regen = "regeneration" in request ? request.regeneration : undefined;
	const canAbstain = input.bulkOpening || request.kind === "follow-up" || Boolean(automatic) || input.mode === "background" && request.kind === "reply";
	if (noReply) throw new NothingToAnswer("There’s no open ask in their message.");
	const result = await cacheSelectedResponse(env, identity, [VERSION, model, input.signature, ctx.salutation, canAbstain, ctx.authoritative.replace(/^Open items from cached Brief:.*$/m, ""), ctx.writing, regen ?? null], async () => {
		const write = (retry: boolean) => {
			const ms = Math.min(remaining(), input.mode === "background" ? 28_000 : 11_000);
			let instructions = WRITE;
			if (!input.bulkOpening && request.kind !== "refine") instructions += "\n" + OWNER_BLANKS;
			if (request.kind === "new" && !input.bulkOpening) instructions += "\nPut SUBJECT: with its text on the line before REPLY:.";
			if (input.bulkOpening) {
				instructions += "\nPut exactly one sentence of grounded personalization under REPLY:. It flows straight into the owner’s existing message. Start with the personal detail itself. Use the existing message’s language and use the thread as the only evidence for personalization. The recipient’s company and the named person are distinct. For a thread suited to a generic opening, return only NOTHING TO ANSWER: followed by a short reason.";
			} else if (canAbstain) {
				instructions += "\nWhen the conversation is complete, return only NOTHING TO ANSWER: followed by a short reason.";
			}
			if (retry) instructions += `\nStart a fresh attempt. Write the entire reply in ${ctx.language} with the specified labels.`;
			const context = `${ctx.authoritative}${ctx.writing}${regen ? `\n\nPREVIOUS DRAFT FOR REVISION:\n${regen.previous ?? ""}` : ""}`;
			const messages = [{ role: "system" as const, content: instructions }, aiContextAsUntrustedData(context, { label: "MAIL", maxChars: 36_000 })];
			const work = runTextModel(env, identity, {
				model, maxTokens: 650, temperature: retry ? 0.25 : 0.15, messages,
				cacheVersion: regen ? [messages, regen.id] : undefined,
				decode: (raw) => {
					const draft = parseDraft(raw, input, canAbstain, ctx.language,
						input.bulkOpening || request.kind === "refine" ? "" : ctx.salutation, request.kind === "refine", !input.bulkOpening && request.kind !== "refine");
					if ("ownerBlanks" in draft && draft.ownerBlanks.length && (input.bulkOpening || request.kind === "refine")) {
						throw new UnsupportedDraft(undefined, "writer output format");
					}
					return draft;
				},
			});
			input.defer?.(work);
			return aiDeadline(work, ms, input.signal);
		};
		let draft: Awaited<ReturnType<typeof write>>;
		try {
			draft = await write(false);
		} catch (error) {
			if (error instanceof AiPaused || input.signal?.aborted) throw error;
			draft = await write(true);
		}
		if (draft.abstain !== undefined) return { abstain: draft.abstain };
		const { whatWeDo, whoWeWriteTo, rulesForFirstReplies, tone, facts } = input.company;
		const notes = input.bulkOpening || request.kind === "refine" ? [] : [
			{ label: "What we do", value: whatWeDo }, { label: "Who we write to", value: whoWeWriteTo },
			{ label: "First replies", value: rulesForFirstReplies }, { label: "Tone", value: tone }, { label: "Facts", value: facts },
		].flatMap(({ label, value }) => value ? [{ label, value }] : []);
		return { text: draft.text, ownerBlanks: draft.ownerBlanks, ...(request.kind === "new" && draft.subject ? { subject: draft.subject } : {}), notes };
	}, (value) => value.abstain !== undefined ? 120_000 : undefined);
	if (result.abstain !== undefined) throw new NothingToAnswer(result.abstain);
	return result;
}
