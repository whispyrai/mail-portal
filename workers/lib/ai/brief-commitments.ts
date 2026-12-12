import { mailTokens } from "./draft-follow-up.ts";
import type { MailEvidence } from "./drafts.ts";

type Side = "us" | "them";
export type BriefLine = { text: string; citations: string[] };
type Commitment = BriefLine & { side: Side; topic: Set<string> };

const PROMISE = /^(?:I|we)(?:(?:['’]ll| (?:will|can))\s+(?=(?:send|share|deliver|return|fix|correct|add|provide|replace|confirm|forward|upload|submit|attach|change|update|check|review|use|split|ask|put|keep|show|pull)\b)| owe\s+(?:you\s+)?)/iu;
const ARABIC_PROMISE = /^(?:(?:هبعت|هنبعت|هيبعت|سأرسل|سنرسل|هارسل|هراجع|هنراجع|هضيف|هنضيف)\s+)/u;
const ARABIC_DELIVERED = /^(?:بعت|بعتنا|أرسلت|أرسلنا|أرفقت|أضفت|تم إرسال|تم إضافة)\b|^(?:بعت|بعتنا|أرسلت|أرسلنا|أرفقت|أضفت|تم إرسال|تم إضافة)\s/u;
const RECAP = /\b(?:same list|open items?|outstanding items?|what(?:’|'| i)s left|remaining actions?|remaining items?)\b/iu;
const DECISION = /\b(?:confirmed|approved|on hold|paused|agreed)\b/iu;
const EXPLICIT_DEBT = /\b(?:I|we) owe\b/iu;
const DELIVERED = /\b(?:(?:sent|shared|attached|provided|fixed|updated|delivered|uploaded|submitted|added|received|confirmed)\b|here (?:is|are)|(?:is|are) (?:done|complete)|no longer (?:needed|required))/iu;
const ACTION = /^(?:(?:send|share|deliver|return|fix|correct|add|provide|replace|confirm|forward|upload|submit|attach|change|update|check|review|use|split|ask|put|keep|show|pull)\s+)/iu;
const JOINS = /\s+and\s+(?=(?:the |(?:send|share|deliver|return|fix|correct|add|provide|replace|confirm|forward|upload|submit|attach|change|update|check|review)\s))/iu;

const aliases = new Map([
	["wording", "copy"], ["الحجوزات", "reservation"], ["شيت", "sheet"], ["الحجز", "reservation"],
]);
const generic = new Set("corrected final new old short buyer send sheet tab date report approve note nothing apology".split(" "));

function topic(text: string) {
	const subject = text.split(/\s+(?:by|once|before|after|until|tomorrow|today|next|on\s+\p{Lu})\b|\s+بعد(?:\s+ما)?\s/iu)[0]!;
	return new Set(mailTokens(subject.replace(ACTION, "").replace(ARABIC_PROMISE, ""))
		.map((word) => aliases.get(word) ?? aliases.get(word.replace(/s$/u, "")) ?? word.replace(/s$/u, ""))
		.filter((word) => word.length > 2 && !generic.has(word)));
}

function sameTopic(a: Set<string>, b: Set<string>) {
	const shared = [...a].filter((word) => b.has(word));
	return shared.length > 0 && shared.length >= Math.min(a.size, b.size) && shared.length >= .5 * Math.max(a.size, b.size);
}

function parts(body: string) {
	return body.split(/(?<=[.!?؟])\s+|\n+/u).map((text) => text.trim()).filter(Boolean);
}

function promises(text: string) {
	const english = PROMISE.exec(text);
	if (!english) return ARABIC_PROMISE.test(text) ? [text] : [];
	const owed = /\bowe\b/i.test(english[0]);
	const [work] = text.slice(english[0].length).split(/,\s+(?:but|the|which|and (?:I|we))\b/iu);
	const action = owed ? "Send " : ACTION.exec(work!)?.[0] ?? "";
	return work!.split(JOINS).map((part, i) => (owed || i > 0 && !ACTION.test(part) ? action + part : part));
}

export function codeCommitments(messages: MailEvidence[], sideOf: (mail: MailEvidence) => Side) {
	const open: Commitment[] = [];
	const recaps = messages.map(({ body }, index) => RECAP.test(body) && DECISION.test(body) ? index : -1);
	const recap = Math.max(...recaps);
	const recapWindow = recap < 0 ? 0 : Math.max(0, recap - 2);
	for (const [index, mail] of messages.entries()) {
		const side = sideOf(mail);
		for (const sentence of parts(mail.body)) {
			const items = (index >= recapWindow || EXPLICIT_DEBT.test(sentence) ? promises(sentence) : []).flatMap((text) => {
				const terms = topic(text);
				return terms.size ? [{ side, text: text[0]!.toUpperCase() + text.slice(1).replace(/[.،,]+$/u, "") + ".", topic: terms, citations: [mail.id] }] : [];
			});
			const resolved = !items.length && (DELIVERED.test(sentence) || ARABIC_DELIVERED.test(sentence)) && !/[?؟]$/u.test(sentence) ? topic(sentence) : null;
			for (let i = open.length - 1; i >= 0; i--) {
				const previous = open[i]!;
				if ((resolved && [...previous.topic].every((word) => resolved.has(word))) ||
					(previous.side === side && items.some((item) => sameTopic(item.topic, previous.topic)))) open.splice(i, 1);
			}
			open.push(...items);
		}
	}
	return {
		us: open.filter(({ side }) => side === "us").map(({ text, citations }) => ({ text, citations })),
		them: open.filter(({ side }) => side === "them").map(({ text, citations }) => ({ text, citations })),
	};
}

export function repeatsCommitment(line: BriefLine, commitments: BriefLine[]) {
	const topics = parts(line.text).flatMap((sentence) => sentence.split(JOINS).map(topic));
	return commitments.some((item) => topics.some((terms) => sameTopic(topic(item.text), terms)));
}
