import { z } from "zod";
import { parseRecipientText } from "../../../shared/recipient-addresses.ts";
import { aiDraftParts, type AiDraftParts } from "../../../shared/ai-draft-parts.ts";
import { parseOwnerBlanks } from "../../../shared/owner-blanks.ts";
import { COMPANY_NOTE_FIELDS } from "../../../shared/company-notes.ts";
import type { LedgerView } from "../../../shared/conversation-ledger.ts";
import type { MessageClassification } from "../../../shared/message-classification.ts";
import type { Env } from "../../types.ts";
import { BULK_OPENING_PROMPT, DRAFT_FRAME_PROMPT, type CompanyNotes } from "../prompts.ts";
import { arabicContactName, arabicSignedName, firstContactName, replyGreeting } from "./draft-format.ts";
import { arabicText, draftLanguage, type DraftLanguage } from "./draft-language.ts";
import { emailAddress, isReplyableDraftMail } from "./replyable-mail.ts";
import { AiPaused } from "./usage.ts";
import { QWEN } from "./model-rates.ts";
import type { SentWriting } from "./writing.ts";
import { buildEvidencePack, sentByMailbox, sourceUnits, type Evidence } from "./evidence.ts";
import { runAiFrame, streamedEntries } from "./frame.ts";
import { quotableInDraft, renderDraftLines } from "./draft-lines.ts";
import { companyDraftLines } from "./company-draft-policy.ts";
import { promisesNextAction } from "./draft-prose.ts";
import { sentAnswers } from "./sent-answers.ts";
import { refineText } from "./refine.ts";

export { draftEvidence, sentByMailbox } from "./evidence.ts";
export const DRAFT_MODEL = QWEN;
export const BACKGROUND_DRAFT_MS = 60_000;

export type MailEvidence = { id: string; date?: string; authored?: boolean; sender: string; senderName?: string; subject: string; body: string; attachmentNames?: string[]; recipient?: string; folderId?: string; place?: string; rawHeaders?: string | null; classification?: MessageClassification | null };
const regeneration = { regeneration: z.object({ id: z.string().uuid() }).optional() };
const conversation = { conversationId: z.string().min(1).max(200), threadMailboxId: z.string().min(1).max(320).optional(), messageId: z.string().min(1).max(200).optional() };
export const draftSchema = z.discriminatedUnion("kind", [
	z.object({ ...regeneration, ...conversation, kind: z.literal("reply"), note: z.string().trim().max(2000).optional() }),
	z.object({ ...regeneration, ...conversation, kind: z.literal("follow-up") }),
	z.object({ ...regeneration, kind: z.literal("new"), prompt: z.string().trim().min(1).max(2000), recipient: z.string().max(320).optional() }),
	z.object({ kind: z.literal("refine"), action: z.enum(["shorter", "warmer", "more-formal", "arabic", "english"]), text: z.string().trim().min(1).max(5000) }),
]);
export type DraftRequest = z.infer<typeof draftSchema>;
export type DraftProgress = (text: string, parts: AiDraftParts) => Promise<void>;
type DraftInput = {
	request: DraftRequest; mailboxId: string; actorUserId: string; shared: boolean; company: CompanyNotes;
	examples: SentWriting[]; ledger?: LedgerView | null; cachedOnly?: boolean; onStart?: () => Promise<void>; greeting?: string; senderName?: string; thread: MailEvidence[];
	threadMailboxId?: string; now?: number; model?: string; signal?: AbortSignal;
	mode?: "background" | "on-demand";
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
	constructor(reason: string) { super(`Nothing to answer. ${reason}`, reason); }
}

export function draftTarget(input: Pick<DraftInput, "request" | "mailboxId" | "thread" | "threadMailboxId" | "mode">) {
	const { request, mailboxId, thread, threadMailboxId = mailboxId } = input;
	const isOurs = (m: MailEvidence) => sentByMailbox(m, mailboxId) || sentByMailbox(m, threadMailboxId);
	const latest = thread.at(-1);
	const outbound = latest && isOurs(latest);
	const received = [...thread].reverse().filter((m) => !isOurs(m));
	const inbound = received.find((m) => !m.classification?.feedback) ?? received[0];
	const selected = request.kind === "reply" && request.messageId && input.mode !== "background"
		? received.find((m) => m.id === request.messageId && (!m.classification?.feedback || m === inbound)) : undefined;
	const target = request.kind === "new" ? undefined : selected ?? (outbound ? latest : inbound);
	return { isOurs, latest, outbound, inbound, target };
}

export function writerExamples(input: DraftInput, correspondent: string, languageText: string) {
	const current = new Set(input.thread.map(({ id }) => id));
	const thread = "conversationId" in input.request ? input.request.conversationId : undefined;
	const eligible = input.examples.filter((mail) => !current.has(mail.id) && mail.threadId !== thread && mail.body.trim().length >= 15);
	const priority = (mail: SentWriting) => Number(parseRecipientText(mail.recipients).includes(correspondent)) * 2 +
		Number(arabicText(mail.body) === arabicText(languageText));
	const seen = new Set<string>();
	return eligible.sort((a, b) => priority(b) - priority(a)).filter(({ threadId, id }) => {
		const key = threadId ?? id;
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	}).slice(0, 3).map(({ body }) => body.trim());
}

export function draftContext(input: DraftInput) {
	const { request, mailboxId, thread } = input;
	const { target, inbound, outbound, latest, isOurs } = draftTarget(input);
	const following = Boolean(target && target === latest && outbound);
	const instruction = request.kind === "new" ? request.prompt : request.kind === "reply" ? request.note : undefined;
	const source = following ? inbound ?? target : target;
	// A follow-up continues our own message, so it speaks the language we last wrote in.
	const spoken = following ? target : source;
	const languageText = spoken?.body.trim() || spoken?.subject || instruction || "";
	const language: DraftLanguage = draftLanguage(languageText);
	const correspondent = request.kind === "new" ? parseRecipientText(request.recipient ?? "")[0] ?? "" :
		following ? parseRecipientText(target?.recipient ?? "")[0] ?? "" : emailAddress(target?.sender ?? "");
	const contact = [...thread].reverse().find((mail) => !isOurs(mail) && emailAddress(mail.sender) === correspondent);
	const display = contact?.senderName || contact?.sender.match(/^([^<>]+)<[^<>]+>\s*$/u)?.[1];
	const person = contact?.classification?.company && !contact.classification.role && display === contact.classification.company
		? undefined : firstContactName(correspondent, display);
	const arabic = language === "Arabic";
	const arabicDisplay = contact && [arabicSignedName(contact.body), ...input.ledger?.theirs
		.filter(({ address }) => address === correspondent).map(({ name }) => name) ?? [], display]
		.find((name) => name && arabicText(name));
	const name = arabic ? arabicContactName(person, arabicDisplay) : person;
	const fromSent = thread.filter(isOurs).map((mail) => ({ ...mail, recipients: mail.recipient ?? "" }));
	const prior = [...fromSent, ...input.examples].filter(({ recipients }) => parseRecipientText(recipients).includes(correspondent));
	const greeting = replyGreeting(prior, arabic) ?? replyGreeting(input.examples, arabic, input.greeting) ?? (arabic ? "أهلاً" : "Hi");
	const salutation = input.bulkOpening || (!correspondent && request.kind !== "new") ? "" :
		name ? `${greeting} ${name}${arabic ? "،" : ","}` : arabic ? "مرحباً،" : "Hello,";
	const voice = writerExamples(input, correspondent, languageText);
	const lengths = voice.map((text) => text.split(/\s+/u).length).sort((a, b) => a - b);
	const now = input.now ?? Date.now();
	const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "Africa/Cairo", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
	const pack = buildEvidencePack({
		thread, mailboxId, targetId: target?.id, threadMailboxId: input.threadMailboxId, ledger: input.ledger,
		company: input.company, voice, today, instruction,
	});
	const asks = pack.evidence.filter(({ kind, side, status }) => kind === "ask" && status === "open" &&
		side === (following ? "us" : "them"));
	const openAsks = asks.map(({ text }) => text);
	const past = sentAnswers(input.examples, {
		threadIds: new Set([...thread.map(({ id }) => id), ...("conversationId" in request ? [request.conversationId] : [])]),
		subject: source?.subject, asks: [...openAsks, source?.body.slice(0, 1000) ?? "", instruction ?? ""], language,
	});
	pack.evidence.push(...past.evidence);
	if (instruction && request.kind === "new" && !input.bulkOpening) {
		pack.evidence.push(...instruction.split(/(?<=[.!?؟])\s+|\n+/u)
			.map((text, index): Evidence => ({ id: `owner-${index}`, kind: "owner", text: text.trim() }))
			.filter(({ text }) => text && text.length <= 640));
	}
	const companyLines = following || input.bulkOpening ? [] :
		companyDraftLines(input.company, target, arabic, pack.evidence);
	const budget = pack.evidence.some(({ kind, side, status, text }) =>
		kind === "ask" && side === "us" && status === "open" && /\bbudget\b|الميزانية|الرينج/iu.test(text));
	const demo = companyLines.some((entry) => "action" in entry && entry.action === "demo") ||
		Boolean(/\boffer\b[^.!?\n]{0,80}\b(?:walkthrough|demo)\b/iu.test(input.company.rulesForFirstReplies ?? "") &&
			(target && /\b(?:demo|walkthrough)\b|ديمو|عرض توضيحي/iu.test(target.body)));
	const supportResolved = Boolean(latest?.classification?.feedback && inbound && target === inbound && !isOurs(inbound));
	const ourPendingAction = following && target && inbound && (input.ledger
		? input.ledger.commitments.some(({ by, author, source, status, strength }) =>
			by === "us" && Boolean(author.address) && status === "open" && strength === "firm" && source.messageId === target.id && promisesNextAction(source.text))
		: sourceUnits(target.body).some(({ text }) => promisesNextAction(text)));
	const fixed = companyLines.length ? companyLines :
		ourPendingAction ? [{ kind: "owner", slot: "next_action" }] :
		following && budget ? [{ kind: "action", action: "follow_up" }, { kind: "action", action: "budget" }] :
		supportResolved ? [{ kind: "action", action: "support_thanks" }] : [];
	const lastSentDate = following && target?.date ? new Date(target.date) : null;
	const sentDate = lastSentDate && !Number.isNaN(lastSentDate.valueOf())
		? new Intl.DateTimeFormat(arabic ? "ar-EG-u-nu-latn" : "en-GB", { timeZone: "Africa/Cairo", day: "numeric", month: "long" }).format(lastSentDate)
		: undefined;
	const topic = source?.subject.replace(/^(?:\s*(?:re|fwd?|aw|رد|إعادة توجيه)\s*:\s*)+/iu, "").trim();
	return { target, outbound, following, language, salutation, pack, asks, openAsks, topic, pastOffers: past.offers, budget, demo, sentDate, fixed, typicalWords: lengths[Math.floor(lengths.length / 2)] ?? 45 };
}

const draftOutput = z.object({ lines: z.array(z.unknown()).max(12) });

/** The model sees what it may copy as evidence and the rest of the conversation as context it reads but never copies. */
const quotable = (evidence: Evidence[], options: Parameters<typeof quotableInDraft>[1]) => ({
	evidence: evidence.filter((source) => quotableInDraft(source, options)),
	context: evidence.filter((source) => !quotableInDraft(source, options)),
});

export async function makeDraft(env: Env, input: DraftInput & { cachedOnly: true }): Promise<DraftResult | null>;
export async function makeDraft(env: Env, input: DraftInput): Promise<DraftResult>;
export async function makeDraft(env: Env, input: DraftInput): Promise<DraftResult | null> {
	const { request, mailboxId, actorUserId } = input;
	if (request.kind === "refine") {
		if (input.cachedOnly) return null;
		const rewritten = await refineText(env, { mailboxId, actorUserId }, { action: request.action, text: request.text, model: input.model, signal: input.signal, defer: input.defer })
			.catch((error: unknown) => {
				if (input.signal?.aborted || error instanceof AiPaused) throw error;
				throw new UnsupportedDraft(undefined, "A rewrite needs the original meaning");
			});
		if (!rewritten) throw new UnsupportedDraft(undefined, "A rewrite needs the original meaning");
		return { ...parseOwnerBlanks(rewritten.text), parts: aiDraftParts("", rewritten.text), claims: [], notes: [], language: rewritten.language };
	}
	const background = input.mode === "background";
	const ctx = draftContext(input);
	if (background && (request.kind !== "reply" || ctx.outbound || !ctx.target || !isReplyableDraftMail(ctx.target, input.threadMailboxId ?? mailboxId))) {
		if (input.cachedOnly) return null;
		throw new NothingToAnswer("This message doesn’t need a reply.");
	}
	if (background && (input.ledger && input.ledger.owed !== "us" ||
		!input.alreadyNeedsReply && ctx.target?.classification?.label !== "needs_reply")) {
		if (input.cachedOnly) return null;
		throw new NothingToAnswer("There’s no open ask in their message.");
	}
	if (ctx.language !== "English" && ctx.language !== "Arabic") {
		if (input.cachedOnly) return null;
		throw new UnsupportedDraft("Drafts are written in English or Arabic.");
	}
	const feature = input.bulkOpening ? "bulk_first_line" : "writing_draft";
	const citationOptions = { bulk: input.bulkOpening, targetId: ctx.target?.id,
		sameMailbox: !input.threadMailboxId || input.threadMailboxId.toLowerCase() === mailboxId.toLowerCase() };
	const render = (lines: unknown[]) => renderDraftLines(lines, ctx.pack.evidence, {
		...citationOptions, language: ctx.language, following: ctx.following, policy: input.company.rulesForFirstReplies, pastOffers: ctx.pastOffers,
		shared: input.shared, sentDate: ctx.sentDate, budget: ctx.budget, demo: ctx.demo, asks: ctx.asks, topic: ctx.topic,
	});
	const bodyText = (lines: ReturnType<typeof render>) => lines.map(({ text }) => text).join("\n");
	const assemble = (body: string) => parseOwnerBlanks([ctx.salutation, body].filter(Boolean).join("\n\n"));
	let preview = "";
	input.signal?.throwIfAborted();
	const result = ctx.fixed.length ? render(ctx.fixed) : await runAiFrame(env, { feature, mailboxId, actorUserId, background }, {
		prompt: input.bulkOpening ? BULK_OPENING_PROMPT : DRAFT_FRAME_PROMPT,
		pack: { ...ctx.pack, ...quotable(ctx.pack.evidence, citationOptions),
			openAsks: ctx.openAsks, pastOffers: ctx.pastOffers,
			kind: input.bulkOpening ? "opening" : ctx.following ? "follow-up" : request.kind,
			writer: input.senderName || mailboxId, team: input.shared, language: ctx.language, typicalWords: ctx.typicalWords,
			availableActions: { budget: ctx.budget, demo: ctx.demo } },
		model: input.model, signal: input.signal, cachedOnly: input.cachedOnly,
		fresh: "regeneration" in request && Boolean(request.regeneration),
		timeout: background && !input.cachedOnly ? BACKGROUND_DRAFT_MS : undefined,
		onStart: input.onStart, defer: input.defer,
		progress: input.progress && (async (raw) => {
			const entries = streamedEntries(raw, "lines").slice(0, 12);
			if (!entries.length) return;
			const body = bodyText(render(entries));
			const { text } = assemble(body);
			if (text !== preview) {
				preview = text;
				await input.progress?.(text, aiDraftParts(ctx.salutation, body));
			}
		}),
		decode: (raw) => {
			const proposal = draftOutput.parse(raw).lines;
			const lines = render(proposal);
			if (proposal.length && !lines.length) throw new UnsupportedDraft(undefined, "No checked sentence");
			if (input.bulkOpening && (!lines.length || lines.some(({ source }) => source === "owner"))) {
				throw new UnsupportedDraft(undefined, "A first line needs a checked sentence");
			}
			return lines;
		},
	}).catch((error: unknown) => {
		// Only a model that answered with no line we could check becomes the owner-blank draft; a failed run fails.
		if (background || !(error instanceof UnsupportedDraft)) throw error;
		return [];
	});
	if (!result) return null;
	if (!result.length && background) {
		if (input.cachedOnly) return null;
		throw new NothingToAnswer("This message doesn’t need a reply.");
	}
	if (!result.length && request.kind === "new" && !input.bulkOpening) throw new UnsupportedDraft();
	// With nothing checkable from the model: a follow-up carries our open ask forward in our words; a reply thanks them
	// and leaves the owner one blank per open ask (two at most), each naming the ask it answers.
	const fallback = ctx.following
		? [{ kind: "action", action: "follow_up" }, ...ctx.asks.slice(0, 1).map(({ id, text }) => ({ kind: "claim", text, cites: [id] }))]
		: [{ kind: "action", action: "thanks" }, ...(ctx.asks.length ? ctx.asks.slice(0, 2).map(({ id }) => ({ kind: "owner", cites: [id] })) : [{ kind: "owner" }])];
	const lines = result.length ? result : input.bulkOpening ? [] : render(fallback);

	const notes = input.bulkOpening ? [] : COMPANY_NOTE_FIELDS.flatMap(([field, label]) => {
		const value = input.company[field];
		return value ? [{ label, value }] : [];
	});
	const body = bodyText(lines);
	return { ...assemble(body), parts: aiDraftParts(ctx.salutation, body), claims: lines, notes, language: ctx.language };
}

type DraftResult = {
	text: string;
	parts: AiDraftParts;
	language: DraftLanguage;
	ownerBlanks: ReturnType<typeof parseOwnerBlanks>["ownerBlanks"];
	claims: ReturnType<typeof renderDraftLines>;
	notes: { label: string; value: string }[];
};
