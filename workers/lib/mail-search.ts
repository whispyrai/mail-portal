import { draftOfAnotherSql } from "../durableObject/draft-ownership.ts";
import { messageIdentitySql } from "../../shared/message-identity.ts";
import { currentFolderId, Folders, getFolderDisplayName, InternalFolders } from "../../shared/folders.ts";
import { junkReasonSql, messagesOfListSql } from "../durableObject/lists.ts";
import { hasAttachmentsSql, snippetSourceSql } from "./list-projection.ts";
import { htmlToSnippet } from "../../shared/html-text.ts";
import { foldArabic, foldArabicTerm } from "../../shared/arabic-search.ts";
import {
	MAIL_SEARCH_LIMITS,
	SearchQueryError,
	parseSearchQuery,
	type ParsedSearch,
} from "../../shared/mail-search.ts";
import {
	SAVED_VIEW_SORT_COLUMNS,
	type SavedViewSortColumn,
	type SavedViewSortDirection,
} from "../../shared/saved-views.ts";

const MAX_DO_SQL_BOUND_PARAMETERS = 100;

export interface MailSearchOptions {
	/** Legacy free-text seam used by tools and existing Saved Views. */
	query?: string;
	terms?: string[];
	phrases?: string[];
	folder?: string | string[];
	from?: string | string[];
	to?: string | string[];
	subject?: string | string[];
	filename?: string | string[];
	date_start?: string;
	date_end?: string;
	is_read?: boolean;
	has_attachment?: boolean;
	sortColumn?: unknown;
	sortDirection?: unknown;
	page?: number;
	limit?: number;
	groupByConversation?: boolean;
	excludeSpam?: boolean;
	/** Who reads: a teammate's unsent draft is never among their hits. */
	viewer?: string;
}

export interface MailSearchPlan {
	dataSql: string;
	dataParams: Array<string | number>;
	countSql: string;
	countParams: Array<string | number>;
	page: number;
	limit: number;
	/** The free-text terms a preview centers on (searchSnippet). */
	needles: string[];
}

class Parameters {
	readonly values: Array<string | number> = [];

	add(value: string | number): string {
		this.values.push(value);
		return `?${this.values.length}`;
	}
}

function boundedValues(
	value: string | string[] | undefined,
	label = "Search filter",
	maxValues: number = MAIL_SEARCH_LIMITS.valuesPerFilter,
): string[] {
	const source = Array.isArray(value) ? value : value ? [value] : [];
	if (
		source.length > maxValues ||
		source.some((item) => item.length > MAIL_SEARCH_LIMITS.tokenChars)
	) {
		throw new SearchQueryError(
			"QUERY_TOO_LARGE",
			`${label} contains too many or oversized values`,
		);
	}
	const values = source
		.map((item) => item.trim())
		.filter(Boolean);
	return [...new Set(values)].slice(0, maxValues);
}

/**
 * One FTS5 phrase. Unquoted terms match as a prefix of their last word, so
 * "contr" finds "contract"; a value with no letters or digits matches nothing.
 */
function ftsPhrase(value: string, prefix: boolean): string | null {
	if (!/[\p{L}\p{N}]/u.test(value)) return null;
	const indexed = prefix ? foldArabicTerm(value) : foldArabic(value);
	if (prefix && /^(?:disablement|disabled|disabling)$/i.test(indexed)) return '"disabl" *';
	return `"${indexed.replaceAll('"', '""')}"${prefix ? " *" : ""}`;
}

function ftsAny(column: string, values: string[]): string | null {
	const phrases = values.map((value) => ftsPhrase(value, true));
	if (phrases.some((phrase) => phrase === null)) return null;
	return `${column} : (${phrases.join(" OR ")})`;
}

interface NormalizedSearch {
	needles: string[];
	/** Needles the person quoted: matched as exact phrases, not prefixes. */
	phrases: Set<string>;
	from: string[];
	to: string[];
	subject: string[];
	filename: string[];
	folder: string[];
	dateStart?: string;
	dateEnd?: string;
	isRead?: boolean;
	hasAttachment: boolean;
	excludeSpam: boolean;
	viewer?: string;
}

function mergeParsed(options: MailSearchOptions): NormalizedSearch {
	let parsed: ParsedSearch | undefined;
	if (options.query?.trim()) parsed = parseSearchQuery(options.query);
	const phrases = new Set([...(parsed?.phrases ?? []), ...boundedValues(options.phrases, "Search phrases", MAIL_SEARCH_LIMITS.tokens)].map((value) => value.trim()));
	const needles = [
		...new Set(
			[
				...(parsed?.terms ?? []).filter((term, _, all) => all.length === 1 || /[\p{L}\p{N}]/u.test(term)),
				...(parsed?.phrases ?? []),
				...boundedValues(
					options.terms,
					"Search terms",
					MAIL_SEARCH_LIMITS.tokens,
				),
				...boundedValues(
					options.phrases,
					"Search phrases",
					MAIL_SEARCH_LIMITS.tokens,
				),
			]
				.map((value) => value.trim())
				.filter(Boolean),
		),
	];
	const words = needles.filter((value) => phrases.has(value) || /[\p{L}\p{N}]/u.test(value));
	if (needles.length > MAIL_SEARCH_LIMITS.tokens) {
		throw new SearchQueryError(
			"QUERY_TOO_LARGE",
			`Search cannot contain more than ${MAIL_SEARCH_LIMITS.tokens} terms`,
		);
	}
	for (const [label, date] of [
		["Start date", options.date_start ?? parsed?.date_start],
		["End date", options.date_end ?? parsed?.date_end],
	] as const) {
		if (date && (date.length > 40 || !Number.isFinite(Date.parse(date)))) {
			throw new SearchQueryError("INVALID_QUERY", `${label} is invalid`);
		}
	}
	return {
		needles: words.length ? words : needles,
		phrases,
		from: boundedValues(options.from ?? parsed?.from, "Sender filter"),
		to: boundedValues(options.to ?? parsed?.to, "Recipient filter"),
		subject: boundedValues(options.subject ?? parsed?.subject, "Subject filter"),
		filename: boundedValues(options.filename ?? parsed?.filename, "Filename filter"),
		folder: boundedValues(options.folder ?? parsed?.folder, "Folder filter"),
		dateStart: options.date_start ?? parsed?.date_start,
		dateEnd: options.date_end ?? parsed?.date_end,
		isRead: options.is_read ?? parsed?.is_read,
		hasAttachment: Boolean(options.has_attachment ?? parsed?.has_attachment),
		excludeSpam: options.excludeSpam ?? false,
		viewer: options.viewer,
	};
}

/** The FTS5 expression every text filter folds into, or `false` when a value can match nothing. */
function ftsExpression(search: NormalizedSearch): string | null | false {
	const parts: string[] = [];
	for (const needle of search.needles) {
		const phrase = ftsPhrase(needle, !search.phrases.has(needle));
		if (!phrase) return false;
		parts.push(phrase);
	}
	for (const [column, values] of [
		["sender", search.from],
		["recipients", search.to],
		["subject", search.subject],
		["files", search.filename],
	] as const) {
		if (!values.length) continue;
		const clause = ftsAny(column, values);
		if (!clause) return false;
		parts.push(clause);
	}
	return parts.length ? parts.join(" AND ") : null;
}

const LIST_IDS = Object.values(Folders) as string[];
/** The list id a search filter names, by id or by name, case aside. */
// A list is named by its id, its name or an id it had before ("in:archive" is Done).
const listNamed = (value: string) => {
	const word = currentFolderId(value.toLowerCase());
	return LIST_IDS.find((id) => id === word || getFolderDisplayName(id).toLowerCase() === word) ?? "";
};

function fragments(search: NormalizedSearch, params: Parameters) {
	const fts = ftsExpression(search);
	// The search index never holds retired outbound copies.
	const conditions = fts ? [] : [`e.folder_id <> '${InternalFolders.RETIRED_OUTBOUND}'`];
	if (fts === false) conditions.push("0");
	if (search.excludeSpam && !search.folder.length) {
		conditions.push(`NOT EXISTS (SELECT 1 FROM conversation_state junk
			WHERE junk.conversation_id = COALESCE(e.thread_id, e.id) AND junk.place = 'junk')`);
		conditions.push(`e.folder_id <> '${Folders.DRAFT}'`);
	}
	if (search.viewer) conditions.push(`NOT ${draftOfAnotherSql("e", params.add(search.viewer))}`);
	// A list is named by its id or its name ("Done", "Junk"); one that names no list holds nothing.
	if (search.folder.length) conditions.push(`(${search.folder.map((value) => messagesOfListSql("e", listNamed(value))).join(" OR ")})`);
	if (search.dateStart) conditions.push(`e.date >= ${params.add(search.dateStart)}`);
	if (search.dateEnd) conditions.push(`e.date < ${params.add(search.dateEnd)}`);
	if (search.isRead !== undefined) conditions.push(`e.read = ${params.add(search.isRead ? 1 : 0)}`);
	if (search.hasAttachment) {
		conditions.push("EXISTS (SELECT 1 FROM attachments has_attachment WHERE has_attachment.email_id = e.id)");
	}
	if (!fts) return { from: "emails e", where: `WHERE ${conditions.join(" AND ")}`, indexed: false };
	const match = `emails_fts MATCH ${params.add(fts)}`;
	return {
		fts, match,
		from: conditions.length
			? "emails_fts JOIN email_search_docs d ON d.doc = emails_fts.rowid JOIN emails e ON e.id = d.email_id"
			: "emails_fts",
		where: `WHERE ${[match, ...conditions].join(" AND ")}`,
		indexed: true,
	};
}

function explicitSort(options: MailSearchOptions): {
	column: SavedViewSortColumn;
	direction: SavedViewSortDirection;
} | null {
	if (
		typeof options.sortColumn !== "string" ||
		!SAVED_VIEW_SORT_COLUMNS.includes(options.sortColumn as SavedViewSortColumn)
	) return null;
	return {
		column: options.sortColumn as SavedViewSortColumn,
		direction: options.sortDirection === "ASC" ? "ASC" : "DESC",
	};
}

/** Clean preview text for a search hit, centered on the first term it contains. */
export function searchSnippet(source: string, needles: string[], length = 220): string {
	const text = htmlToSnippet(source, Number.MAX_SAFE_INTEGER);
	const lower = text.toLowerCase();
	const at = needles.map((needle) => lower.indexOf(needle.toLowerCase())).find((position) => position >= 0) ?? -1;
	if (at <= 90) return htmlToSnippet(text, length);
	return `…${htmlToSnippet(text.slice(at - 89), length - 1)}`;
}

/**
 * Build a bounded SQLite plan. Text filters (words, from:, to:, subject:,
 * filename:) run through the emails_fts index the mailbox keeps by trigger,
 * so a search never reads the whole mailbox.
 */
/**
 * The plan of a search: its page of hits and how many match. With `every`, its data query reads instead the identity
 * (shared/message-identity.ts) of every hit, all pages, so a search across mailboxes can count each message once.
 */
export function buildMailSearchPlan(options: MailSearchOptions, every = false): MailSearchPlan {
	const search = mergeParsed(options);
	const page = Number.isInteger(options.page) && Number(options.page) > 0
		? Number(options.page)
		: 1;
	const limit = Number.isInteger(options.limit)
		? Math.min(Math.max(Number(options.limit), 1), 100)
		: 25;
	const dataParams = new Parameters();
	const data = fragments(search, dataParams);
	const fileNeedles = [...search.needles, ...search.filename];
	const matchedAttachment = fileNeedles.length && !every
		? `(SELECT MIN(result_attachment.filename) FROM attachments result_attachment
			 WHERE result_attachment.email_id = e.id AND (
				${fileNeedles
					.map((value) => `instr(lower(result_attachment.filename), lower(${dataParams.add(value)})) > 0`)
					.join(" OR ")}
			 ))`
		: "NULL";
	const selectedSort = explicitSort(options);
	const sortColumns: Record<SavedViewSortColumn, string> = {
		date: "e.date",
		sender: "e.sender",
		recipient: "e.recipient",
		subject: "e.subject",
		read: "e.read",
	};
	const order = selectedSort
		? `${sortColumns[selectedSort.column]} ${selectedSort.direction}, e.id ASC`
		: "e.date DESC, e.id ASC";
	const byRelevance = data.indexed && !selectedSort;
	const window = every ? "" : `LIMIT ${dataParams.add(limit)} OFFSET ${dataParams.add((page - 1) * limit)}`;
	const indexFrom = "emails_fts JOIN email_search_docs d ON d.doc = emails_fts.rowid JOIN emails e ON e.id = d.email_id";
	const matchName = [...search.needles, ...search.subject, ...search.from, ...search.filename]
		.map((needle) => ftsPhrase(needle, !search.phrases.has(needle))).filter(Boolean).join(" OR ");
	const ranked = byRelevance && !!data.fts && !!matchName;
	const bound = ranked && !options.groupByConversation && !every ? `LIMIT ${dataParams.add(page * limit)}` : "";
	const strongMatch = ranked
		? data.where.replace(data.match!, `emails_fts MATCH ${dataParams.add(`(${data.fts}) AND {subject sender files}: (${matchName})`)}`)
		: "";
	const subjectNeedles = search.needles.map((needle) => ftsPhrase(needle, !search.phrases.has(needle))).filter(Boolean);
	const allInSubject = ranked && options.groupByConversation && subjectNeedles.length > 1
		? data.where.replace(data.match!, `emails_fts MATCH ${dataParams.add(`(${data.fts}) AND subject : (${subjectNeedles.join(" AND ")})`)}`)
		: "";
	const subjectPairs = allInSubject && subjectNeedles.length >= 3 && subjectNeedles.length <= 6
		? subjectNeedles.flatMap((first, index) => subjectNeedles.slice(index + 1).map((second) => `(${first} AND ${second})`))
		: [];
	const twoInSubject = subjectPairs.length
		? data.where.replace(data.match!, `emails_fts MATCH ${dataParams.add(`(${data.fts}) AND subject : (${subjectPairs.join(" OR ")})`)}`)
		: "";
	// Keep two index-ordered windows for ungrouped hits. Conversation search can also
	// rank the full subject before a partial subject or an incidental body hit.
	const group = "COALESCE(e.thread_id, e.id)";
	const candidates = options.groupByConversation ? `
		matches AS MATERIALIZED (
			SELECT e.id, ${group} AS conversation, ${data.indexed ? "emails_fts.rowid" : "NULL"} AS doc,
				${ranked ? twoInSubject ? "3" : allInSubject ? "2" : "1" : "0"} AS relevance
			FROM ${data.indexed ? indexFrom : data.from} ${data.where}
			${ranked ? `UNION ALL SELECT e.id, ${group}, emails_fts.rowid, ${twoInSubject ? "2" : allInSubject ? "1" : "0"}
				FROM ${indexFrom} ${strongMatch}` : ""}
			${allInSubject ? `UNION ALL SELECT e.id, ${group}, emails_fts.rowid, 0 FROM ${indexFrom} ${allInSubject}` : ""}
			${twoInSubject ? `UNION ALL SELECT e.id, ${group}, emails_fts.rowid, 1 FROM ${indexFrom} ${twoInSubject}` : ""}
		), hits AS MATERIALIZED (
			SELECT e.id, doc, relevance FROM (
				SELECT m.*, ROW_NUMBER() OVER (PARTITION BY conversation ORDER BY
					${ranked ? "m.relevance, e.date DESC, m.doc DESC" : byRelevance ? "m.doc DESC" : order}) AS pick
				FROM matches m JOIN emails e ON e.id = m.id
			) JOIN emails e USING (id)
			WHERE pick = 1 ORDER BY ${ranked ? "relevance, e.date DESC, doc DESC" : byRelevance ? "e.date DESC, doc DESC" : order}
			${window}
		)` : ranked ? `
		strong AS MATERIALIZED (
			SELECT d.email_id AS id, emails_fts.rowid AS doc, 0 AS relevance FROM ${indexFrom}
			${strongMatch} ORDER BY emails_fts.rowid DESC ${bound}
		),
		recent AS MATERIALIZED (
			SELECT d.email_id AS id, emails_fts.rowid AS doc, 1 AS relevance FROM ${indexFrom}
			${data.where} ORDER BY emails_fts.rowid DESC ${bound}
		),
		hits AS MATERIALIZED (
			SELECT id, doc, relevance FROM strong
			UNION ALL
			SELECT id, doc, relevance FROM recent WHERE doc NOT IN (SELECT doc FROM strong)
			ORDER BY relevance, doc DESC
			${window}
		)` : `
		hits AS MATERIALIZED (
			SELECT ${data.indexed ? "d.email_id AS id, emails_fts.rowid AS doc" : "e.id, NULL AS doc"}
			FROM ${data.indexed ? indexFrom : data.from}
			${data.where}
			ORDER BY ${byRelevance ? "emails_fts.rowid DESC" : order}
			${window}
		)`;
	const relevanceOrder = options.groupByConversation ? "hits.relevance, e.date DESC, hits.doc DESC" : "hits.relevance, hits.doc DESC";
	const dataSql = every ? `WITH ${candidates} SELECT ${messageIdentitySql("e")} AS identity FROM hits JOIN emails e ON e.id = hits.id` : `
		WITH ${candidates}
		SELECT e.id, e.message_id, ${messageIdentitySql("e")} AS identity, ${ranked ? "hits.relevance" : "0"} AS search_relevance, e.subject, e.sender, e.sender_name, e.recipient, e.cc, e.bcc, e.date,
			e.read, e.in_reply_to, e.email_references,
			${hasAttachmentsSql("e")} AS has_attachments,
			e.thread_id, e.folder_id, e.classification,
			c.id AS conversation_id, c.ai_label, st.place, st.owed, st.seq AS state_seq,
			CASE WHEN st.place = 'junk' THEN ${junkReasonSql("c.id", "e.sender")} END AS junk_reason, COALESCE(st.read = 0, e.read = 0) AS thread_unread_count,
			c.message_count - COALESCE((SELECT d.message_count FROM conversation_folders d
				WHERE d.conversation_id = c.id AND d.folder_id = '${Folders.DRAFT}'), 0) AS thread_count,
			EXISTS(SELECT 1 FROM email_body_objects body_object
			       WHERE body_object.email_id = e.id) AS body_external,
			${snippetSourceSql("e")} AS snippet,
			${matchedAttachment} AS matched_attachment_filename
		FROM hits JOIN emails e ON e.id = hits.id LEFT JOIN conversations c ON c.id = ${group}
		LEFT JOIN conversation_state st ON st.conversation_id = COALESCE(e.thread_id, e.id)
		ORDER BY ${ranked ? relevanceOrder : byRelevance ? "hits.doc DESC" : order}`;

	const countParams = new Parameters();
	const count = fragments(search, countParams);
	const countSql = `SELECT COUNT(${options.groupByConversation ? `DISTINCT ${group}` : "*"}) AS total FROM ${options.groupByConversation && count.indexed ? indexFrom : count.from} ${count.where}`;
	if (
		dataParams.values.length > MAX_DO_SQL_BOUND_PARAMETERS ||
		countParams.values.length > MAX_DO_SQL_BOUND_PARAMETERS
	) {
		throw new SearchQueryError(
			"QUERY_TOO_LARGE",
			"Search uses too many combined filters",
		);
	}
	return {
		dataSql,
		dataParams: dataParams.values,
		countSql,
		countParams: countParams.values,
		page,
		limit,
		needles: search.needles,
	};
}
