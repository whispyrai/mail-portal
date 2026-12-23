import type { AiSearchFilters } from "../../shared/ai-search-interpreter.ts";
import { decodeCursor, encodeCursor, type SearchPage } from "../../shared/lists.ts";
import type { MessageCopy } from "../../shared/conversation.ts";
import type { MailboxAttachmentItem } from "../../shared/mailbox-attachments.ts";
import type { Env } from "../types.ts";
import { getMailboxStub } from "./email-helpers.ts";
import { searchWithAi } from "./semantic-unified-search.ts";
import { copyIn, extraCopies, holdersOf } from "./list-merge.ts";
import { identityHash } from "../../shared/message-identity.ts";
import type { HeldCopy } from "../durableObject/list-engine.ts";

/** The per-mailbox search reads in fixed pages of this size; a merged page reads the ones covering what it needs. */
const MAILBOX_PAGE = 25;
const PAGE = 25;

type Found = Awaited<ReturnType<typeof searchWithAi>>;
type Row = Record<string, unknown> & {
	id: string; date: string; subject?: string | null; sender?: string | null; sender_name?: string | null; thread_id?: string | null;
	message_id?: string | null; identity?: string; conversation_id?: string | null; copies?: MessageCopy[];
	thread_unread_count?: number; state_seq?: number | null;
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
			recipient: "", read: true, identity: (semantic as { identity?: string }).identity,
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
/** The conversations a mailbox holds a message in, for each of `identities`. */
export type ReadCopies = (mailboxId: string, identities: string[]) => Promise<HeldCopy[]>;

/** A mailbox's search through `searchWithAi`, one fixed page at a time. */
export const searchReader = (env: Env, input: { actorUserId: string; query: string; timezone: string; files: boolean; waitUntil(work: Promise<unknown>): void }): ReadSearch =>
	(mailboxId, page) => searchWithAi(env, { ...input, stub: getMailboxStub(env, mailboxId), mailboxId, page, limit: MAILBOX_PAGE });

export const copiesReader = (env: Env): ReadCopies => (mailboxId, identities) => getMailboxStub(env, mailboxId).messageCopies(identities);

/**
 * One page of a search across `mailboxes`. Each mailbox's search keeps its own order; the page takes, hit by hit, the
 * best of each mailbox's next one, so what a mailbox gives is always its next hits and the cursor (how many each has
 * given) never repeats or skips one while the matches stand still. A message several mailboxes match (one identity,
 * shared/message-identity.ts) is one hit: the first of those mailboxes gives it and the others pass over it, wherever
 * it falls in their order. Each mailbox tells every match's identity with its first page, so the count is exact from the
 * first page, and each hit carries the copy of its message in every mailbox that holds one, matched or not, so an
 * action on it acts in each.
 */
export async function searchPage(read: ReadSearch, readCopies: ReadCopies, input: { mailboxes: string[]; query: string; cursor?: string | null }): Promise<SearchPage<SearchHit> | null> {
	const cursor = decodeCursor<{ taken: Record<string, number> }>(input.cursor, "taken");
	if (input.cursor && !cursor) return null;
	const taken = cursor?.taken ?? {};
	const answers = await Promise.all(input.mailboxes.map(async (mailboxId) => {
		const from = taken[mailboxId] ?? 0;
		// The fixed pages covering more than a page from `from`, so no mailbox runs dry before the page is full.
		const first = Math.floor(from / MAILBOX_PAGE) + 1;
		const last = Math.floor((from + PAGE) / MAILBOX_PAGE) + 1;
		const pages = await Promise.all(Array.from({ length: last - first + 1 }, (_, index) => read(mailboxId, first + index)));
		const hits = pages.flatMap((answer) => hitsOf(mailboxId, input.query, answer)).slice(from - (first - 1) * MAILBOX_PAGE);
		return {
			mailboxId, hits, total: pages[0].totalCount, identities: [...new Set(pages[0].identities)], filters: pages[0].filters,
			more: pages.at(-1)!.totalCount > last * MAILBOX_PAGE,
		};
	}));
	const holders = holdersOf(input.mailboxes, new Map(answers.map((answer) => [answer.mailboxId, answer.identities])));
	const items: SearchHit[] = [];
	const next = { ...taken };
	const heads = new Map(answers.map((answer) => [answer.mailboxId, 0]));
	while (items.length < PAGE) {
		const best = answers.map((answer) => answer.hits[heads.get(answer.mailboxId)!]).filter(Boolean).sort(order)[0];
		if (!best) break;
		heads.set(best.mailboxId, heads.get(best.mailboxId)! + 1);
		next[best.mailboxId] = (next[best.mailboxId] ?? 0) + 1;
		// Another mailbox's match is this message's hit.
		const first = best.email.identity ? holders.get(identityHash(best.email.identity))?.[0] : undefined;
		if (first && first !== best.mailboxId) continue;
		items.push(best);
	}
	await withCopies(readCopies, input.mailboxes, items);
	const more = answers.some((answer) => answer.more || heads.get(answer.mailboxId)! < answer.hits.length);
	return {
		items,
		total: answers.reduce((sum, answer) => sum + answer.total, 0) - extraCopies(answers.map((answer) => answer.identities)),
		filters: answers.find((answer) => answer.filters)?.filters ?? null,
		nextCursor: more ? encodeCursor({ taken: next }) : null,
	};
}

/** Each hit carries its message's copy in every other mailbox that holds one. */
async function withCopies(readCopies: ReadCopies, mailboxes: string[], hits: SearchHit[]) {
	const named = hits.filter((hit) => hit.email.identity);
	if (!named.length || mailboxes.length < 2) return;
	const found = new Map<string, MessageCopy[]>();
	await Promise.all(mailboxes.map(async (mailboxId) => {
		const identities = [...new Set(named.filter((hit) => hit.mailboxId !== mailboxId).map((hit) => hit.email.identity!))];
		if (!identities.length) return;
		for (const copy of await readCopies(mailboxId, identities)) {
			found.set(copy.identity, [...found.get(copy.identity) ?? [], copyIn(mailboxId, copy)]);
		}
	}));
	for (const hit of named) {
		const elsewhere = (found.get(hit.email.identity!) ?? []).filter((copy) => copy.mailboxId !== hit.mailboxId);
		if (!elsewhere.length) continue;
		hit.email.copies = [{
			mailboxId: hit.mailboxId, conversationId: hit.email.conversation_id ?? hit.email.thread_id ?? hit.email.id,
			read: !hit.email.thread_unread_count, stateSeq: hit.email.state_seq ?? null,
		}, ...elsewhere];
		if (elsewhere.some((copy) => !copy.read)) hit.email.thread_unread_count = 1;
	}
}
