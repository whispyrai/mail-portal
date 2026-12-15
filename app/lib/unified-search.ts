import type { AiSearchFilters } from "../../shared/ai-search-interpreter.ts";
import type { Email, MailboxAttachmentItem } from "../types/index.ts";

/** A conversation a search found, in the mailbox it is in, with why it matched. */
export type SearchHit = { mailboxId: string; email: Email; reason?: string; rank: number };
/** A file of a message a search found. */
export type FileHit = { mailboxId: string; item: MailboxAttachmentItem };

export function searchFilterTokens(filters: AiSearchFilters): string[] {
	const term = (v: string) => /[\s"]/.test(v) ? `"${v.replaceAll('"', "")}"` : v;
	return [
		...filters.terms.map(term), ...filters.phrases.map((v) => `"${v.replaceAll('"', "")}"`),
		...filters.from.map((v) => `from:${term(v)}`), ...filters.to.map((v) => `to:${term(v)}`),
		...filters.subject.map((v) => `subject:${term(v)}`), ...filters.filename.map((v) => `filename:${term(v)}`),
		...filters.folders.map((v) => `in:${term(v)}`),
		...(filters.isRead == null ? [] : [filters.isRead ? "is:read" : "is:unread"]),
		...(filters.hasAttachment ? ["has:attachment"] : []),
		...(filters.after ? [`after:${filters.after}`] : []), ...(filters.before ? [`before:${filters.before}`] : []),
	];
}


export function defaultMailSearchTab(query: string): "files" | "conversations" {
	return /(?:^|\s)filename:|(?:^|\s)(?:pdf|docx|xlsx|pptx|attachment|file)(?=\s|[?.!,]|$)|\.(?:pdf|docx|xlsx|pptx)(?=\s|$)/i.test(query)
		? "files" : "conversations";
}
