import { z } from "zod";
import type { LedgerParty, LedgerSide, LedgerView } from "../../../shared/conversation-ledger.ts";
import type { CompanyNotes } from "../prompts.ts";
import { plainDraftText, stripDraftGreeting } from "./draft-format.ts";
import type { MailEvidence } from "./drafts.ts";
import { Folders } from "../../../shared/folders.ts";
import { emailAddress } from "./replyable-mail.ts";

export function sentByMailbox(mail: MailEvidence, mailbox: string) {
	return mail.authored === true || (mail.folderId === Folders.SENT && emailAddress(mail.sender) === mailbox.toLowerCase());
}

export function draftEvidence(thread: MailEvidence[], mailbox: string, targetId?: string, threadMailbox = mailbox) {
	return thread.map((mail) => ({
		id: mail.id, side: sentByMailbox(mail, threadMailbox) || sentByMailbox(mail, mailbox) ? "mailbox" : "correspondent",
		date: mail.date, sender: mail.sender, senderName: mail.senderName, subject: mail.subject,
		body: mail.id === targetId ? mail.body : mail.body.slice(0, 1800), attachmentNames: mail.attachmentNames,
	}));
}

export type Evidence = {
	id: string;
	text: string;
	kind: "body" | "subject" | "attachment" | "ask" | "commitment" | "fact" | "date" | "company" | "owner" | "sent_answer";
	side?: LedgerSide;
	messageId?: string;
	start?: number;
	end?: number;
	status?: "open" | "fulfilled" | "withdrawn";
	date?: string;
	sentAt?: string;
};

export function sourceUnits(text: string) {
	return [...text.matchAll(/\S[^\n]*?(?:[.!?؟。！？](?=\s|$)|(?=\n|$))/gu)]
		.map((match) => ({ text: match[0].trimEnd(), start: match.index }))
		.filter(({ text }) => text.length >= 5 && text.length <= 640);
}

const modelParty = ({ address, name, company, role }: LedgerParty) => ({ address, name, company, role });

export function buildEvidencePack(input: {
	mailboxId: string; thread: MailEvidence[]; ledger?: LedgerView | null; company?: CompanyNotes;
	threadMailboxId?: string; targetId?: string; voice?: string[]; today?: string; instruction?: string;
}) {
	const thread = draftEvidence(input.thread, input.mailboxId, input.targetId, input.threadMailboxId);
	const messages = new Map(thread.map((mail) => [mail.id, mail]));
	const evidence: Evidence[] = [];
	const add = (value: Omit<Evidence, "id">) => void evidence.push({ id: String(evidence.length + 1), ...value });
	const company = input.company;
	// These fields are published facts. The other fields guide tone and policy.
	for (const source of [company?.whatWeDo, company?.facts]) {
		for (const { text } of sourceUnits(source ?? "")) add({ kind: "company", text });
	}
	// The ledger preserves older evidence even when the thread excerpts are bounded.
	const addLedger = (kind: Evidence["kind"], source: { messageId: string; start: number; end: number; text: string }, status?: Evidence["status"], date?: string) => {
		const mail = messages.get(source.messageId);
		if (mail && source.text.trim() && source.text.length <= 640) {
			add({ kind, ...source, side: mail.side === "mailbox" ? "us" : "them", status, date, sentAt: mail.date });
		}
	};
	for (const item of input.ledger?.asks.slice(-24) ?? []) addLedger("ask", item.source, item.status);
	for (const item of input.ledger?.commitments.slice(-24) ?? []) addLedger("commitment", item.source, item.status);
	for (const fact of input.ledger?.facts.slice(-24) ?? []) addLedger("fact", fact);
	for (const { at, source } of input.ledger?.dates.slice(-24) ?? []) addLedger("date", source, undefined, at);
	const picked = new Set([thread[0], ...thread.slice(-8), ...thread.filter((mail) => mail.side === "mailbox").slice(-3), messages.get(input.targetId ?? "")]);
	for (const mail of thread.filter((row) => picked.has(row))) {
		const side = mail.side === "mailbox" ? "us" : "them";
		const subject = mail.subject.slice(0, 200);
		if (subject.trim()) add({ kind: "subject", text: subject, messageId: mail.id, side, sentAt: mail.date });
		for (const text of mail.attachmentNames ?? []) add({ kind: "attachment", text, messageId: mail.id, side, sentAt: mail.date });
		const parts = sourceUnits(mail.body);
		for (const part of (mail.id === input.targetId ? [...parts.slice(0, 20), ...parts.slice(Math.max(20, parts.length - 8))] : parts.slice(0, 8))) {
			add({ kind: "body", ...part, end: part.start + part.text.length, messageId: mail.id, side, sentAt: mail.date });
		}
	}
	return {
		evidence, target: input.targetId, today: input.today ?? new Date().toISOString().slice(0, 10),
		policy: company ? { audience: company.whoWeWriteTo, firstReplies: company.rulesForFirstReplies, tone: company.tone } : undefined,
		parties: input.ledger ? { persona: input.ledger.rosterName ?? input.ledger.persona, ours: input.ledger.ours.map(modelParty), theirs: input.ledger.theirs.map(modelParty), owed: input.ledger.owed } : undefined,
		instruction: input.instruction,
		voice: input.voice?.map((text) => stripDraftGreeting(text).slice(0, 650)),
	};
}

export const citedLine = z.object({
	text: z.string().trim().min(1).max(640),
	cites: z.array(z.string().max(80)).min(1).max(8),
});

export function validateClaim(line: z.infer<typeof citedLine>, evidence: Evidence[], eligible: (source: Evidence) => boolean) {
	// Whole spans preserve negation, qualifiers, roles and quantities. A partial
	// phrase from the right message is insufficient to support an assertion.
	const sources = line.cites.map((id) => evidence.find((source) => source.id === id));
	if (!sources.every((source): source is Evidence => Boolean(source && eligible(source) && source.text.trim() === line.text))) return null;
	const text = plainDraftText(line.text);
	if (!text || /[{}\p{Bidi_Control}]/u.test(text)) return null;
	return { text, sources };
}

export function briefClaim(source: Evidence) {
	return { text: source.text.trim(), cites: [source.id] };
}
