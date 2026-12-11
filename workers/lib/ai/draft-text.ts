import type { MailEvidence } from "./drafts.ts";

export const CONTENT_WORD = /[\p{L}\p{N}]{3,}/gu;

export function numberTokens(text: string): string[] {
	const normalized = text.replace(/[٠-٩۰-۹]/g, (digit) => String(digit.charCodeAt(0) - (/[٠-٩]/.test(digit) ? 0x660 : 0x6f0))).replace(/^[ \t]*\d{1,2}[.)](?=[ \t])/gm, "");
	return normalized.match(/\p{N}+(?:[.,:/٬٫-]\p{N}+)*/gu) ?? [];
}

export function normalizeProof(text: string) {
	return text.toLowerCase().replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, " ").trim();
}

const SUBJECT_PREFIX = /^(?:(?:re|fwd?|aw):\s*)+/i;
const DRAFT_METADATA = /^\s*(?:\x60{3}|(?:[-*]\s*)?(?:\*{1,2})?(?:["']?(?:subject|subj|from|to|cc|bcc|date|sent|message-id|reply-to|source(?:s| ids?|\s+\d+)?|proof|evidence|quote|metadata|notes?|body|reasoning)["']?)(?:\*{1,2})?\s*[:：]|<\/?(?:EVIDENCE|SOURCE)\b|>\s)/i;

export function cleanThreadDraft(body: string, thread: MailEvidence[], proof: string[] = []) {
	const subjects = new Set(thread.map(({ subject }) => normalizeProof(subject.replace(SUBJECT_PREFIX, ""))).filter(Boolean));
	const unquote = (line: string) => normalizeProof(line.trim().replace(/^["“'‘«]+|["”'’»]+$/gu, ""));
	const proofLines = new Set(proof.map(normalizeProof));
	const result = body.split(/\r?\n/).flatMap((line) => {
		const value = line.trim();
		const quoted = /^["“'‘«](.+)["”'’»]$/u.exec(value);
		if (/^(?:null|undefined|\[\s*\])[,;]?$/i.test(value) || DRAFT_METADATA.test(value) || SUBJECT_PREFIX.test(value) || subjects.has(unquote(value)) ||
			(quoted && (proofLines.has(unquote(value)) || thread.some((mail) => normalizeProof(mail.body).includes(unquote(value)))))) return [];
		return [line];
	}).join("\n").replace(/\n{3,}/g, "\n\n").trim();
	// Retry ambiguous inline dumps rather than risk leaving fragments of evidence in the draft.
	if (/[{}\x60]|<\/?(?:EVIDENCE|SOURCE)>|\b(?:subject|sources?|proof|metadata):\s*[\[{"'“]/i.test(result)) return null;
	if ([...result.matchAll(/["“«]([^"”»\n]+)["”»]/gu)].some(([, quote]) => subjects.has(normalizeProof(quote!)) ||
		proofLines.has(normalizeProof(quote!)))) return null;
	return result;
}

/** The blank fields of a form they sent: short labels on their own line ending in a colon. */
export function formFields(inbound: string) {
	return [...inbound.matchAll(/^\s*([^\n:]{2,100}):[ \t]*$/gm)].map(([, label]) => label!.trim()).filter((label) => label.split(/\s+/).length <= 8);
}

/** A reply to a form fills each field with what our side has given (our mail, notes or identity, in our words or near them, or one of the options its label offers); every other field is to follow. */
export function fillForm(body: string, inbound: string, authority: string[], arabic: boolean) {
	const labels = formFields(inbound);
	const later = arabic ? "لاحقاً" : "to follow";
	const given = (field: string, value: string) => {
		const answer = normalizeProof(value).replace(/[.,;]+$/, "");
		const words = answer.match(CONTENT_WORD) ?? [];
		return !!answer && (answer === later || normalizeProof(field).split(/\s*\/\s*|\s+or\s+/).includes(answer) || authority.some((source) => source.includes(answer) ||
			words.length >= 3 && words.filter((word) => source.includes(word)).length >= 0.8 * words.length &&
			numberTokens(answer).every((number) => numberTokens(source).includes(number))));
	};
	const seen = new Set<string>();
	let last = -1;
	const lines = body.split("\n").map((line, index) => {
		const [, label = "", value = ""] = /^\s*([^\n:]{2,100}):[ \t]*(.*)$/.exec(line) ?? [];
		const field = labels.find((name) => normalizeProof(name) === normalizeProof(label));
		if (!field) return line;
		seen.add(field);
		last = index;
		return given(field, value) ? line : `${field}: ${later}`;
	});
	if (labels.length < 2 || !seen.size) return body;
	lines.splice(last + 1, 0, ...labels.filter((name) => !seen.has(name)).map((name) => `${name}: ${later}`));
	return lines.join("\n");
}
