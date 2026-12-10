import type { AiSearchFilters } from "../../shared/ai-search-interpreter.ts";
import type { SemanticSearchResult } from "../../shared/semantic-search.ts";
import { mailboxPath } from "../../shared/api-request.ts";
import type { Email, MailboxAttachmentItem } from "../types/index.ts";

import { post } from "../services/api-request.ts";

type SemanticHit = SemanticSearchResult & { conversationId: string };
type Hit = { lexical?: Email & { search_relevance?: number }; semantic?: SemanticHit };
export type SearchHit = { mailboxId: string; email: Email; reason?: string; rank: number };

export async function searchMailbox(mailboxId: string, query: string, timezone: string, page: number, limit: number, signal: AbortSignal) {
	const answer = await post<{ results: Hit[]; totalCount: number; filters: AiSearchFilters | null }>(`${mailboxPath(mailboxId)}/ai/search`, { query, timezone, page, limit }, { signal });
	const words = (answer.filters ? [...answer.filters.terms, ...answer.filters.phrases] : query.split(/\s+/).filter((word) => word && !word.includes(":"))).map((word) => word.toLowerCase());
	const items = answer.results.flatMap(({ lexical, semantic }): SearchHit[] => {
		const email = lexical ?? (semantic && {
			id: semantic.messageId, conversation_id: semantic.conversationId, folder_id: semantic.folderId,
			subject: semantic.subject, sender: semantic.counterparty, date: semantic.date, snippet: semantic.excerpt,
			recipient: "", read: true, starred: false,
		});
		if (!email) return [];
		const reason = semantic?.source === "attachment" ? `File · ${semantic.attachmentFilename} · ${semantic.excerpt}` :
			semantic?.excerpt && lexical ? `Message · ${semantic.excerpt}` :
			lexical && bodyOnly(lexical, words) ? "Matched in the message text" : undefined;
		return [{ mailboxId, email, reason, rank: lexical?.search_relevance ?? (lexical ? 0 : 2) }];
	});
	return { ...answer, items };
}

/** A lexical hit whose subject and sender hold none of the searched words matched in its text (the row's preview
 * shows the passage): the row says so, setting it apart from subject matches. */
function bodyOnly(email: Email, words: string[]) {
	const seen = `${email.subject} ${email.sender} ${email.sender_name ?? ""}`.toLowerCase();
	return words.length > 0 && !words.some((word) => seen.includes(word));
}


export function searchMailboxFiles(mailboxId: string, query: string, timezone: string, page: number, limit: number, signal: AbortSignal) {
	return post<{ files: MailboxAttachmentItem[]; totalCount: number; filters: AiSearchFilters | null }>(
		`${mailboxPath(mailboxId)}/ai/search`, { query, timezone, page, limit, files: true }, { signal },
	);
}

export function searchFilterTokens(filters: AiSearchFilters): string[] {
	const term = (v: string) => /[\s"]/.test(v) ? `"${v.replaceAll('"', "")}"` : v;
	return [
		...filters.terms.map(term), ...filters.phrases.map((v) => `"${v.replaceAll('"', "")}"`),
		...filters.from.map((v) => `from:${term(v)}`), ...filters.to.map((v) => `to:${term(v)}`),
		...filters.subject.map((v) => `subject:${term(v)}`), ...filters.filename.map((v) => `filename:${term(v)}`),
		...filters.folders.map((v) => `in:${term(v)}`),
		...(filters.isRead == null ? [] : [filters.isRead ? "is:read" : "is:unread"]),
		...(filters.isStarred ? ["is:starred"] : []),
		...(filters.hasAttachment ? ["has:attachment"] : []),
		...(filters.after ? [`after:${filters.after}`] : []), ...(filters.before ? [`before:${filters.before}`] : []),
	];
}


export function defaultMailSearchTab(query: string): "files" | "conversations" {
	return /(?:^|\s)filename:|(?:^|\s)(?:pdf|docx|xlsx|pptx|attachment|file)(?=\s|[?.!,]|$)|\.(?:pdf|docx|xlsx|pptx)(?=\s|$)/i.test(query)
		? "files" : "conversations";
}
