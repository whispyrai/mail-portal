import type { Env } from "../types.ts";
import { parseAiSearchInterpreterRequest, serializeAiSearchFilters } from "../../shared/ai-search-interpreter.ts";
import { searchOptionsFromUrl } from "../routes/search.ts";
import { interpretDatedFileQuery, interpretDatedMailQuery, isPlainLanguageMailSearch } from "./ai-search-interpreter.ts";
import { createAiSearchInterpreterRuntime, runAiSearchInterpreter } from "./ai-search-interpreter-runtime.ts";
import { createGlobalSemanticSearchDependencies, searchSemanticEvidence } from "./global-semantic-search.ts";
import { isSemanticSearchEnabled } from "./features.ts";
import { resolveBrand } from "../routes/brand.ts";
import type { MailSearchOptions } from "./mail-search.ts";
import { mergeSearchRanks } from "./semantic-merge.ts";
import { Folders } from "../../shared/folders.ts";
import { identityHashes } from "../../shared/message-identity.ts";

type SearchRow = { id: string; thread_id?: string | null; folder_id?: string | null; identity?: string };
type SearchRpc = {
	searchEmails(options: MailSearchOptions): Promise<SearchRow[]>;
	searchIdentities(options: MailSearchOptions): Promise<string[]>;
	messageIdentities(emailIds: string[]): Promise<Array<{ id: string; identity: string }>>;
	getEmail(id: string, viewer?: string): Promise<SearchRow | null>;
};

export async function searchWithAi(env: Env, input: {
	stub: unknown; mailboxId: string; actorUserId: string;
	query: string; timezone: string; page: number; limit: number; files?: boolean;
	waitUntil(work: Promise<unknown>): void;
}) {
	const { stub, mailboxId, actorUserId, timezone, page, limit } = input;
	const personalInbox = /(?:^|\s)in my inbox\s*$/i.test(input.query);
	const query = personalInbox ? input.query.replace(/(?:^|\s)in my inbox\s*$/i, "").trim() : input.query;
	if (personalInbox) {
		const ownsMailbox = await env.DB.prepare("SELECT 1 FROM mailboxes WHERE id = ? AND owner_user_id = ?")
			.bind(mailboxId, actorUserId).first();
		if (!ownsMailbox) return { results: [], totalCount: 0, identities: [] as string[], filters: null, interpretationState: "lexical" };
	}
	const localDate = new Intl.DateTimeFormat("sv-SE", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
	const parsed = interpretDatedFileQuery(query, localDate) ?? interpretDatedMailQuery(query, localDate);
	const interpreted = parsed ? { state: "parsed" as const, query: serializeAiSearchFilters(parsed), filters: parsed }
		: isPlainLanguageMailSearch(query)
		? await runAiSearchInterpreter(createAiSearchInterpreterRuntime(env, { stub, actorUserId, mailboxId }), {
			actorUserId, mailboxId, request: parseAiSearchInterpreterRequest({ intent: query.trim(), timezone }),
		}).catch(() => ({ state: "unavailable" as const }))
		: null;
	const ready = interpreted?.state === "parsed" || interpreted?.state === "cached" || interpreted?.state === "generated" ? interpreted : null;
	const url = new URL("https://mail.invalid/search");
	url.searchParams.set("q", ready?.query ?? query);
	url.searchParams.set("page", String(page));
	url.searchParams.set("limit", String(limit));
	const options = searchOptionsFromUrl(url);
	if (personalInbox) options.folder = ["inbox"];
	if (input.files) options.has_attachment = true;
	else options.groupByConversation = true;
	options.excludeSpam = true;
	options.viewer = actorUserId;
	return {
		...await rankMailboxSearchPage(stub as SearchRpc, options, { mailboxId, page, limit }, async () => {
			if (input.files || !isSemanticSearchEnabled(env.FEATURES, resolveBrand(env.BRAND).id) || !env.SEMANTIC_INDEX) return [];
			const deps = createGlobalSemanticSearchDependencies(env, input.waitUntil);
			const result = await searchSemanticEvidence({
				...deps,
				listAccessibleMailboxes: async (actor) =>
					(await deps.listAccessibleMailboxes(actor)).filter((row) => row.id === mailboxId),
			}, { actorUserId, query });
			return result.results;
		}),
		filters: ready?.filters ?? null,
		interpretationState: interpreted?.state ?? "lexical",
	};
}

export async function rankMailboxSearchPage<S extends { mailboxId: string; messageId: string }>(
	search: SearchRpc,
	options: MailSearchOptions,
	{ mailboxId, page, limit }: { mailboxId: string; page: number; limit: number },
	querySemantic: () => Promise<S[]>,
) {
	// Every hit's identity digest, all pages: what a search across mailboxes counts each message once by.
	const [rows, identities] = await Promise.all([search.searchEmails(options), search.searchIdentities(options)]);
	const totalCount = identities.length;
	const isConstrained = Boolean(options.from?.length || options.to?.length || options.subject?.length ||
		options.filename?.length || options.folder?.length || options.has_attachment ||
		options.is_read !== undefined || options.date_start || options.date_end);
	const lexicalIds = new Set(rows.map((r) => r.id));
	const semantic = await (async () => {
		if (isConstrained ? !rows.length : totalCount > 0 && page !== 1) return [];
		try {
			const results = await querySemantic();
			const verified = results.filter((r) => r.mailboxId === mailboxId && (!isConstrained || lexicalIds.has(r.messageId)));
			const identityOf = new Map((await search.messageIdentities(verified.map((result) => result.messageId))).map((row) => [row.id, row.identity]));
			return (await Promise.all(verified.map(async (result) => {
				const row = await search.getEmail(result.messageId, options.viewer);
				return row && (!options.excludeSpam || options.folder?.length || row.folder_id !== Folders.DRAFT)
					? { ...result, conversationId: row.thread_id ?? row.id, identity: identityOf.get(result.messageId) } : null;
			}))).filter((r) => r !== null);
		} catch {
			return [];
		}
	})();
	const ranked = rows.length > 0
		? rows.map((lexical) => ({
			lexical, semantic: semantic.find((candidate) => candidate.conversationId === (lexical.thread_id ?? lexical.id)),
		}))
		: mergeSearchRanks(rows, semantic, { lexical: (row) => row.thread_id ?? row.id, semantic: (row) => row.conversationId });
	const offset = totalCount === 0 ? (page - 1) * limit : 0;
	return {
		results: ranked.slice(offset, offset + limit), totalCount: totalCount || ranked.length,
		identities: totalCount ? identities : identityHashes(semantic.flatMap((result) => result.identity ? [result.identity] : [])),
	};
}
