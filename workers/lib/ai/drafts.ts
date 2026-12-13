import { z } from "zod";
import { parseRecipientText } from "../../../shared/recipient-addresses.ts";
import { parseOwnerBlanks } from "../../../shared/owner-blanks.ts";
import { Folders } from "../../../shared/folders.ts";
import { COMPANY_NOTE_FIELDS } from "../../../shared/company-notes.ts";
import type { LedgerView } from "../../../shared/conversation-ledger.ts";
import type { MessageClassification } from "../../../shared/message-classification.ts";
import type { Env } from "../../types.ts";
import { DRAFT_FRAME_PROMPT, type CompanyNotes } from "../prompts.ts";
import { arabicContactName, arabicSignedName, firstContactName, replyGreeting } from "./draft-format.ts";
import { arabicText, draftLanguage, type DraftLanguage } from "./draft-language.ts";
import { emailAddress, isReplyableDraftMail } from "./replyable-mail.ts";
import { AiPaused } from "./usage.ts";
import { QWEN } from "./model-rates.ts";
import type { SentWriting } from "./writing.ts";
import { buildEvidencePack, sentByMailbox, type Evidence } from "./evidence.ts";
import { runAiFrame, streamedEntries } from "./frame.ts";
import { quotableInDraft, renderDraftLines } from "./draft-lines.ts";
import { companyDraftLines } from "./company-draft-policy.ts";
import { refineText } from "./refine.ts";

export { draftEvidence, sentByMailbox } from "./evidence.ts";
export const DRAFT_MODEL = QWEN;
export const BACKGROUND_DRAFT_MS = 60_000;

export type MailEvidence = { id: string; date?: string; authored?: boolean; sender: string; senderName?: string; subject: string; body: string; attachmentNames?: string[]; recipient?: string; folderId?: string; rawHeaders?: string | null; classification?: MessageClassification | null };
const regeneration = { regeneration: z.object({ id: z.string().uuid() }).optional() };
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
	readonly canWriteAnyway: boolean;
	constructor(reason: string, canWriteAnyway = true) { super(`Nothing to answer. ${reason}`, reason); this.canWriteAnyway = canWriteAnyway; }
}

export function draftTarget(input: Pick<DraftInput, "request" | "mailboxId" | "thread" | "threadMailboxId">) {
	const { request, mailboxId, thread, threadMailboxId = mailboxId } = input;
	const isOurs = (m: MailEvidence) => sentByMailbox(m, mailboxId) || sentByMailbox(m, threadMailboxId);
	const latest = thread.at(-1);
	const outbound = latest && isOurs(latest);
	const received = [...thread].reverse().filter((m) => !isOurs(m));
	const inbound = received.find((m) => !m.classification?.feedback) ?? received[0];
	const selected = request.kind === "reply" && request.messageId && !request.automatic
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
	const languageText = source?.body.trim() || source?.subject || instruction || "";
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
		thread: thread.filter(({ folderId }) => folderId !== Folders.JUNK && folderId !== Folders.TRASH), mailboxId, targetId: target?.id, threadMailboxId: input.threadMailboxId, ledger: input.ledger,
		company: input.company, voice, today, instruction,
	});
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
		Boolean(target && /\b(?:demo|walkthrough)\b|ديمو|عرض توضيحي/iu.test(target.body));
	const supportResolved = Boolean(latest?.classification?.feedback && inbound && target === inbound && !isOurs(inbound));
	const fixed = companyLines.length ? companyLines :
		following && budget ? [{ kind: "action", action: "follow_up" }, { kind: "action", action: "budget" }] :
		supportResolved ? [{ kind: "action", action: "support_thanks" }] : [];
	const lastSentDate = following && target?.date ? new Date(target.date) : null;
	const sentDate = lastSentDate && !Number.isNaN(lastSentDate.valueOf())
		? new Intl.DateTimeFormat(arabic ? "ar-EG-u-nu-latn" : "en-GB", { timeZone: "Africa/Cairo", day: "numeric", month: "long" }).format(lastSentDate)
		: undefined;
	return { target, outbound, following, language, salutation, pack, budget, demo, sentDate, fixed, typicalWords: lengths[Math.floor(lengths.length / 2)] ?? 45 };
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
		return { ...parseOwnerBlanks(rewritten.text), claims: [], notes: [], language: rewritten.language };
	}
	const background = input.mode === "background" || (request.kind === "reply" && request.automatic);
	const ctx = draftContext(input);
	if (background && (request.kind !== "reply" || ctx.outbound || !ctx.target || !isReplyableDraftMail(ctx.target, input.threadMailboxId ?? mailboxId))) {
		if (input.cachedOnly) return null;
		throw new NothingToAnswer("This message doesn’t need a reply.", false);
	}
	if (background && (input.ledger && input.ledger.owed !== "us" ||
		!input.alreadyNeedsReply && ctx.target?.classification?.label !== "needs_reply")) {
		if (input.cachedOnly) return null;
		throw new NothingToAnswer("There’s no open ask in their message.");
	}
	const feature = input.bulkOpening ? "bulk_first_line" : "writing_draft";
	const render = (lines: unknown[]) => renderDraftLines(lines, ctx.pack.evidence, {
		language: ctx.language, targetId: ctx.target?.id, following: ctx.following, bulk: input.bulkOpening,
		shared: input.shared, sentDate: ctx.sentDate, budget: ctx.budget, demo: ctx.demo,
	});
	const join = (lines: ReturnType<typeof render>) => [ctx.salutation, lines.map(({ text }) => text).join("\n")].filter(Boolean).join("\n\n");
	let preview = "";
	input.signal?.throwIfAborted();
	const result = ctx.fixed.length ? render(ctx.fixed) : await runAiFrame(env, { feature, mailboxId, actorUserId }, {
		prompt: DRAFT_FRAME_PROMPT,
		pack: { ...ctx.pack, ...quotable(ctx.pack.evidence, { bulk: input.bulkOpening, targetId: ctx.target?.id }),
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
			const text = parseOwnerBlanks(join(render(entries))).text;
			if (text !== preview) {
				preview = text;
				await input.progress?.(text);
			}
		}),
		decode: (raw) => {
			const lines = render(draftOutput.parse(raw).lines);
			if (input.bulkOpening && (!lines.length || lines.some(({ source }) => source !== "evidence"))) {
				throw new UnsupportedDraft(undefined, "A first line needs a source");
			}
			return lines;
		},
	}).catch((error: unknown) => {
		if (background || input.signal?.aborted || error instanceof AiPaused) throw error;
		return [];
	});
	if (!result) return null;
	const proposal = input.bulkOpening && !result.length ? ctx.pack.evidence.find(({ kind, side }) =>
		kind === "subject" && side === "them") : undefined;
	const lines = result.length ? result : render(proposal
		? [{ kind: "claim", text: proposal.text.trim(), cites: [proposal.id] }]
		: [{ kind: "owner" }]);
	const notes = input.bulkOpening ? [] : COMPANY_NOTE_FIELDS.flatMap(([field, label]) => {
		const value = input.company[field];
		return value ? [{ label, value }] : [];
	});
	return { ...parseOwnerBlanks(join(lines)), claims: lines, notes, language: ctx.language };
}

type DraftResult = {
	text: string;
	language: DraftLanguage;
	ownerBlanks: ReturnType<typeof parseOwnerBlanks>["ownerBlanks"];
	claims: ReturnType<typeof renderDraftLines>;
	subject?: string;
	notes: { label: string; value: string }[];
};
