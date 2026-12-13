import type { AiSearchFilters } from "../../shared/ai-search-interpreter.ts";
import { decodeCursor, encodeCursor, type SearchPage } from "../../shared/lists.ts";
import type { MessageCopy } from "../../shared/conversation.ts";
import type { MailboxAttachmentItem } from "../../shared/mailbox-attachments.ts";
import type { Env } from "../types.ts";
import { getMailboxStub } from "./email-helpers.ts";
import { searchWithAi } from "./semantic-unified-search.ts";

/** The per-mailbox search reads in fixed pages of this size; a merged page reads the ones covering what it needs. */
const MAILBOX_PAGE = 25;
const PAGE = 25;

type Found = Awaited<ReturnType<typeof searchWithAi>>;
type Row = Record<string, unknown> & {
	id: string; date: string; subject?: string | null; sender?: string | null; sender_name?: string | null; thread_id?: string | null;
	message_id?: string | null; conversation_id?: string | null; copies?: MessageCopy[];
};
export type SearchHit = { mailboxId: string; email: Row; reason?: string; rank: number };
export type FileHit = { mailboxId: string; item: MailboxAttachmentItem };

/** A lexical hit whose subject and sender hold none of the searched words matched in its text. */
function bodyOnly(email: Row, words: string[]) {
	const seen = `${email.subject ?? ""} ${email.sender ?? ""} ${email.sender_name ?? ""}`.toLowerCase();
	return words.length > 0 && !words.some((word) => seen.includes(word));
}

/** One mailbox's answer as rows: a message hit (or a passage found by meaning), why it matched, and its relevance. */
function hitsOf(mailboxId: string, query: string, answer: Found): SearchHit[] {
	const words = (answer.filters ? [...answer.filters.terms, ...answer.filters.phrases] : query.split(/\s+/).filter((word) => word && !word.includes(":"))).map((word) => word.toLowerCase());
	return answer.results.flatMap(({ lexical, semantic }) => {
		const email = (lexical as Row | undefined) ?? (semantic && {
			id: semantic.messageId, conversation_id: semantic.conversationId, folder_id: semantic.folderId,
			subject: semantic.subject, sender: semantic.counterparty, date: semantic.date, snippet: semantic.excerpt,
			recipient: "", read: true,
		});
		if (!email) return [];
		const reason = semantic?.source === "attachment" ? `File · ${semantic.attachmentFilename} · ${semantic.excerpt}` :
			semantic?.excerpt && lexical ? `Message · ${semantic.excerpt}` :
			lexical && bodyOnly(email, words) ? "Matched in the message text" : undefined;
		const relevance = (lexical as { search_relevance?: number } | undefined)?.search_relevance;
		return [{ mailboxId, email, reason, rank: relevance ?? (lexical ? 0 : 2) }];
	});
}

/** The files of the matched messages, narrowed to the filenames the search names. */
export async function filesOf(env: Env, hits: SearchHit[], filters: AiSearchFilters | null): Promise<FileHit[]> {
	const filenames = filters?.filename ?? [];
	const files = await Promise.all(hits.map(async ({ mailboxId, email }) => {
		const stub = getMailboxStub(env, mailboxId);
		const message = await stub.getEmail(email.id);
		const attachments = (message?.attachments ?? []).filter(({ filename, disposition }) =>
			disposition?.toLowerCase() !== "inline" && (!filenames.length || filenames.some((filter) => filename?.toLowerCase().includes(filter.toLowerCase()))));
		const items = await Promise.all(attachments.map((attachment) => stub.getMailboxAttachment(attachment.id)));
		return items.flatMap((item) => item ? [{ mailboxId, item: item as MailboxAttachmentItem }] : []);
	}));
	return files.flat();
}

/** Most relevant first, then newest, then a fixed tie-break, so a merged page reads the same every time. */
const order = (a: SearchHit, b: SearchHit) => a.rank - b.rank || b.email.date.localeCompare(a.email.date)
	|| a.mailboxId.localeCompare(b.mailboxId) || a.email.id.localeCompare(b.email.id);

export type ReadSearch = (mailboxId: string, page: number) => Promise<Found>;

/** A mailbox's search through `searchWithAi`, one fixed page at a time. */
export const searchReader = (env: Env, input: { actorUserId: string; query: string; timezone: string; files: boolean; waitUntil(work: Promise<unknown>): void }): ReadSearch =>
	(mailboxId, page) => searchWithAi(env, { ...input, stub: getMailboxStub(env, mailboxId), mailboxId, page, limit: MAILBOX_PAGE });

/**
 * One page of a search across `mailboxes`. Each mailbox's search keeps its own order; the page takes, hit by hit, the
 * best of each mailbox's next one, so what a mailbox gives is always its next hits and the cursor (how many each has
 * given) never repeats or skips one while the matches stand still. A message that reached several of the mailboxes
 * (one Message-ID) is one hit: it carries the copies the other mailboxes have given so far (their next two pages), so an
 * action on it acts in each, and the copies are passed over here and on later pages (the cursor keeps the Message-IDs
 * shown and how many copies it folded, so the count read with the last page is the rows shown).
 */
export async function searchPage(read: ReadSearch, input: { mailboxes: string[]; query: string; cursor?: string | null }): Promise<SearchPage<SearchHit> | null> {
	const cursor = decodeCursor<{ taken: Record<string, number>; seen?: string[]; folded?: number }>(input.cursor, "taken");
	if (input.cursor && !cursor) return null;
	const taken = cursor?.taken ?? {};
	const answers = await Promise.all(input.mailboxes.map(async (mailboxId) => {
		const from = taken[mailboxId] ?? 0;
		// The fixed pages covering more than a page from `from`, so no mailbox runs dry before the page is full.
		const first = Math.floor(from / MAILBOX_PAGE) + 1;
		const last = Math.floor((from + PAGE) / MAILBOX_PAGE) + 1;
		const pages = await Promise.all(Array.from({ length: last - first + 1 }, (_, index) => read(mailboxId, first + index)));
		const hits = pages.flatMap((answer) => hitsOf(mailboxId, input.query, answer)).slice(from - (first - 1) * MAILBOX_PAGE);
		return { mailboxId, hits, total: pages[0].totalCount, filters: pages[0].filters, more: pages.at(-1)!.totalCount > last * MAILBOX_PAGE };
	}));
	const items: SearchHit[] = [];
	const next = { ...taken };
	const seen = new Set(cursor?.seen ?? []);
	const shown = new Map<string, SearchHit>();
	let folded = cursor?.folded ?? 0;
	const heads = new Map(answers.map((answer) => [answer.mailboxId, 0]));
	const copyOf = (hit: SearchHit): MessageCopy => ({ mailboxId: hit.mailboxId, conversationId: hit.email.conversation_id ?? hit.email.thread_id ?? hit.email.id });
	while (items.length < PAGE) {
		const best = answers.map((answer) => answer.hits[heads.get(answer.mailboxId)!]).filter(Boolean).sort(order)[0];
		if (!best) break;
		heads.set(best.mailboxId, heads.get(best.mailboxId)! + 1);
		next[best.mailboxId] = (next[best.mailboxId] ?? 0) + 1;
		const key = best.email.message_id;
		const twin = key ? shown.get(key) : undefined;
		if (key && (seen.has(key) || (twin && twin.mailboxId !== best.mailboxId))) {
			folded += 1;
			continue;
		}
		if (key) {
			// Its copies in the other mailboxes, wherever they fall in what each has given: each mailbox scores its own matches.
			const twins = answers.filter((answer) => answer.mailboxId !== best.mailboxId)
				.flatMap((answer) => answer.hits.slice(heads.get(answer.mailboxId)!).filter((hit) => hit.email.message_id === key).slice(0, 1));
			if (twins.length) best.email.copies = [best, ...twins].map(copyOf);
			shown.set(key, best);
		}
		items.push(best);
	}
	const more = answers.some((answer) => answer.more || heads.get(answer.mailboxId)! < answer.hits.length);
	const keys = [...seen, ...shown.keys()];
	return {
		items,
		total: answers.reduce((sum, answer) => sum + answer.total, 0) - folded,
		filters: answers.find((answer) => answer.filters)?.filters ?? null,
		nextCursor: more ? encodeCursor({ taken: next, ...(keys.length ? { seen: keys, folded } : {}) }) : null,
	};
}
