import type { ConversationLedger, LedgerCitation, LedgerItem, LedgerParty, LedgerSide, LedgerView } from "../../shared/conversation-ledger.ts";
import { normalizeMailAddress } from "./mail-address.ts";
import { knownCompany } from "./sender-identity.ts";
import { parseRecipientText } from "../../shared/recipient-addresses.ts";

export const REQUEST = /[?؟]|\b(?:could you|can you|would you|(?:kindly|please) (?:send|confirm|share|let me know|reply|provide|leave|line-check)|let me know|looking for)\b|(?:ممكن|محتاج|أبغى|ارجو|يرجى|برجاء|ينفع)|(?:^|[،\s])عايز(?![^؟\n]{0,20}(?:بعيد|تاني))/iu;
export const EXPLICIT_OWED = /\b(?:I|we) owe you (?!nothing\b|an apology\b|a debt\b)([^.?!\n;]{5,160})/iu;
const PROMISE = /\b(?:(?:I|we)(?:['’]ll| (?:will|plan to|promise to|are going to|owe(?: you)?))|our team will)\s|(?:^|[^\p{L}])(?:سأرسل|سنرسل|هبعت|هنبعت|هأكد|هنأكد)/iu;
const TENTATIVE = /\b(?:I|we) can (?:do|send|share|provide|schedule|deliver|review|show)\b/iu;
const THIRD_PARTY = /^(?!(?:I|We|They|It|The)\b)([A-Z][\p{L}.-]+(?: [A-Z][\p{L}.-]+)?) will (?:review|send|share|confirm|deliver|check|update)\b/u;
const FACT = /\b(?:approved|confirmed|on hold|agreed|attached|completed|delivered|received|made|created|total (?:is|comes to)|budget|price|quote|deadline|due)\b|(?:ميزانية|سعر|اتفق|أكّد|تم إرسال|مرفق|موعد)/iu;
const FULFILLED = /\b(?:sent|shared|attached|provided|here (?:is|are)|have (?:finished|completed|delivered)|received|approved|confirmed|paid|done|resolved)\b|(?:أرسلت|تم إرسال|بعت|مرفق|استلمت|تم تأكيد|أكدت)/iu;
const WITHDRAWN = /\b(?:withdrawn|cancelled|canceled|no longer needed|no need to|disregard|never mind)\b|(?:ألغي|تم إلغاء|مش محتاج)/iu;
const STOP_WORD = /^(?:about|after|again|also|been|before|could|have|here|more|much|need|next|please|send|some|that|them|their|they|this|what|when|will|with|would|your|عليك|ممكن|يرجى)$/iu;
const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const DATE = /\b\d{4}-\d{2}-\d{2}\b|\b(?:end of (?:january|february|march|april|may|june|july|august|september|october|november|december)|(?:january|february|march|april|may|june|july|august|september|october|november|december) \d{1,2}|\d{1,2} (?:january|february|march|april|may|june|july|august|september|october|november|december))(?:,? \d{4})?\b/gi;

function terms(text: string) {
	return new Set((text.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? [])
		.filter((word) => !STOP_WORD.test(word)).map((word) => word.replace(/(?:ments?|ing|ed|s)$/u, "")));
}

function related(a: string, b: string) {
	const left = terms(a);
	const right = terms(b);
	const common = [...left].filter((word) => right.has(word)).length;
	return common >= 2 || (common === 1 && Math.min(left.size, right.size) === 1);
}

const AFFIRMATIVE = /^(?:yes\b|yep\b|confirmed\b|(?:that |it )?sounds (?:great|good|perfect)\b)|\b(?:works(?: for me| for us)?|waiting for your call)\b|(?:^أيوه|^تمام|^نعم)/iu;

function resolve(items: LedgerItem[], citation: LedgerCitation, by: LedgerSide, kind: "ask" | "commitment") {
	const withdrawn = WITHDRAWN.test(citation.text);
	const agrees = kind === "ask" && AFFIRMATIVE.test(citation.text);
	if (!withdrawn && !agrees && !FULFILLED.test(citation.text)) return;
	const from = kind === "ask" && !withdrawn ? (by === "us" ? "them" : "us") : by;
	const open = items.filter((item) => item.status === "open" && item.by === from && item.source.messageId !== citation.messageId);
	const heardTime = /\b\d{1,2}:\d{2}\b/.exec(citation.text)?.[0];
	for (const item of open) {
		const accepts = agrees && (heardTime ? item.source.text.includes(heardTime) : open.length === 1 && citation.text.length <= 20);
		if (accepts || related(item.source.text, citation.text)) {
			item.status = withdrawn ? "withdrawn" : "fulfilled";
			item.resolvedBy = citation;
		}
	}
}

function dateOf(text: string, at: string) {
	if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return Number.isNaN(Date.parse(text)) ? null : text;
	const raw = new Date(at);
	const found = MONTHS.findIndex((month) => text.toLowerCase().includes(month));
	const explicit = /\b\d{4}\b/.exec(text)?.[0];
	let year = Number(explicit ?? raw.getUTCFullYear());
	if (found < 0 || !Number.isFinite(year)) return null;
	const last = new Date(Date.UTC(year, found + 1, 0)).getUTCDate();
	const day = /end of/i.test(text) ? last : Number(/\b\d{1,2}\b/.exec(text)?.[0]);
	if (!(day > 0 && day <= last)) return null;
	if (!explicit && /end of/i.test(text) && Date.UTC(year, found, day + 1) < raw.getTime()) year++;
	return new Date(Date.UTC(year, found, day)).toISOString().slice(0, 10);
}

function upsertParty(parties: LedgerParty[], party: LedgerParty) {
	const prior = parties.find((candidate) => candidate.address === party.address);
	if (!prior) parties.push(party);
	else Object.assign(prior, { name: party.name ?? prior.name, company: party.company ?? prior.company, role: party.role ?? prior.role, actorId: party.actorId ?? prior.actorId });
}

export function emptyLedger(mailbox: string | null = null): ConversationLedger {
	return { mailbox, persona: null, rosterName: null, ours: [], theirs: [], asks: [], commitments: [], facts: [], dates: [], latest: null };
}

export function addMessageEvidence(ledger: ConversationLedger, message: {
	id: string; at: string; by: LedgerSide; author: LedgerParty; recipient: string; body: string; rosterName: string | null;
}) {
	const { id, at, by, author, recipient, body, rosterName } = message;
	ledger.latest = { id, at };
	if (by === "us") {
		ledger.persona = author.name ?? ledger.persona;
		ledger.rosterName = rosterName ?? ledger.rosterName;
		for (const candidate of parseRecipientText(recipient)) {
			const address = normalizeMailAddress(candidate);
			if (!address) continue;
			if (normalizeMailAddress(address) !== ledger.mailbox) upsertParty(ledger.theirs, {
				address, name: null, company: knownCompany(address.toLowerCase().split("@")[1] ?? ""), role: null,
			});
		}
	}
	if (author.address) upsertParty(by === "us" ? ledger.ours : ledger.theirs, author);
	for (const match of body.matchAll(/[^\n]+?(?:[.!?؟]+(?=\s|$)|(?=\n|$))/gu)) {
		const text = match[0].trim();
		if (text.length < 3) continue;
		const start = match.index + match[0].indexOf(text);
		const source = { messageId: id, start, end: start + text.length, text };
		resolve(ledger.asks, source, by, "ask");
		resolve(ledger.commitments, source, by, "commitment");
		if (text.length < 8) continue;
		if (REQUEST.test(text)) ledger.asks.push({ by, author, source, status: "open" });
		const named = THIRD_PARTY.exec(text)?.[1];
		const firm = PROMISE.test(text) || !!named;
		const tentative = TENTATIVE.test(text);
		if (firm || tentative) ledger.commitments.push({
			by, author: named ? { ...author, address: "", name: named } : author, source,
			status: "open", strength: firm ? "firm" : "tentative",
		});
		if (FACT.test(text) && !REQUEST.test(text) && !firm && !tentative) ledger.facts.push(source);
		for (const date of text.matchAll(DATE)) {
			const resolved = dateOf(date[0], at);
			if (resolved) ledger.dates.push({ at: resolved, source: {
				messageId: id, start: start + date.index, end: start + date.index + date[0].length, text: date[0],
			} });
		}
	}
}

export type LedgerAnnotation = {
	ask: LedgerCitation | null;
	commitment: LedgerCitation | null;
	resolved: { kind: "ask" | "commitment"; source: LedgerCitation; status: "fulfilled" | "withdrawn"; evidence: LedgerCitation }[];
};

export function applyLedgerAnnotation(ledger: Pick<LedgerView, "asks" | "commitments">, item: Pick<LedgerItem, "by" | "author">, annotation: LedgerAnnotation) {
	for (const { kind, source, status, evidence } of annotation.resolved) {
		const candidates = kind === "ask" ? ledger.asks : ledger.commitments;
		const open = candidates.find(({ source: original, status }) =>
			status === "open" && source.messageId === original.messageId && source.start === original.start && source.text === original.text);
		if (open) { open.status = status; open.resolvedBy = evidence; }
	}
	if (annotation.ask) ledger.asks.push({ ...item, source: annotation.ask, status: "open" });
	if (annotation.commitment) ledger.commitments.push({ ...item, source: annotation.commitment, status: "open", strength: "firm" });
}

