import { parseModelJson } from "./ai/model-output.ts";
import { z } from "zod";
import {
	AI_SEARCH_INTERPRETER_LIMITS,
	containsUnsafeAiSearchText,
	parseAiSearchFilters,
	parseAiSearchInterpreterResponse,
	serializeAiSearchFilters,
	type AiSearchFilters,
	type AiSearchInterpreterResponse,
} from "../../shared/ai-search-interpreter.ts";
import { wrapUntrustedAiContext } from "../../shared/ai-untrusted-context.ts";
import { parseSearchQuery } from "../../shared/mail-search.ts";
import { buildMailSearchPlan } from "./mail-search.ts";

export const AI_SEARCH_INTERPRETER_AI_CONFIG = {
	feature: "search_interpreter",
	requestedTier: "cheap",
	estimatedCostMicros: 5_000,
	maxTokens: 700,
	temperature: 0,
} as const;

export type AiSearchCatalogEntry = { id: string; name: string };
export type AiSearchCatalog = { folders: AiSearchCatalogEntry[] };

export type AiSearchCatalogSnapshot = {
	catalog: AiSearchCatalog;
	fingerprint: string;
};

export type AiSearchInterpreterModelMessage = {
	role: "system" | "user";
	content: string;
};

export type AiSearchInterpreterModelOutput =
	| { status: "ambiguous" | "unsupported" }
	| { status: "ready"; filters: AiSearchFilters };

export type ParsedAiSearchInterpreterModelOutput = {
	modelOutput: AiSearchInterpreterModelOutput;
	response: Exclude<AiSearchInterpreterResponse, { state: "budget_paused" | "stale" }>;
};

const encoder = new TextEncoder();
const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august",
	"september", "october", "november", "december"];
const FILE_QUERY = new RegExp(`^(.+?)\\s+(pdf|docx|xlsx|pptx)\\s+(?:from|in)\\s+(?:(early|late)\\s+)?(${MONTHS.join("|")})(?:\\s+(20\\d{2}))?$`, "i");

export function interpretDatedFileQuery(query: string, localDate: string): AiSearchFilters | null {
	const match = FILE_QUERY.exec(query.trim().replace(/^(?:please +)?(?:find|show(?: me)?) +(?:the +)?/i, ""));
	if (!match) return null;
	const [, text, extension, part, month, statedYear] = match;
	const monthIndex = MONTHS.indexOf(month!.toLowerCase());
	const [currentYear, currentMonth] = localDate.split("-").map(Number);
	if (!currentYear || !currentMonth) return null;
	const year = statedYear ? Number(statedYear) : currentYear - Number(monthIndex + 1 > currentMonth);
	const end = new Date(Date.UTC(year, monthIndex + (part?.toLowerCase() === "early" ? 0 : 1), part?.toLowerCase() === "early" ? 11 : 1));
	return parseAiSearchFilters({
		terms: [...new Set((text!.normalize("NFC").match(/[\p{L}\p{N}]+/gu) ?? []).filter((word) => !/^(?:a|an|the|of|for|and|to)$/i.test(word)))].slice(0, AI_SEARCH_INTERPRETER_LIMITS.modelValuesPerField), phrases: [], from: [], to: [], subject: [],
		filename: [`.${extension!.toLowerCase()}`], folders: [], isRead: null, hasAttachment: true,
		after: new Date(Date.UTC(year, monthIndex, part?.toLowerCase() === "late" ? 21 : 1)).toISOString().slice(0, 10),
		before: end.toISOString().slice(0, 10),
	});
}
const DATED_SENTENCE = new RegExp(
	String.raw`^(.+?)\s+(?:sent\s+)?(?:in|on|during|from)\s+(?:(early|mid|late)\s+)?(${MONTHS.join("|")})(?:\s+(20\d{2}))?[?.]?$`, "i",
);
const DATED_SENDER = new RegExp(
	String.raw`^(.+?)\s+sent\s+(?:by|from)\s+(.+?)\s+(?:in|on|during)\s+(?:(early|mid|late)\s+)?(${MONTHS.join("|")})(?:\s+(20\d{2}))?[?.]?$`, "i",
);

export function interpretDatedMailQuery(query: string, localDate: string): AiSearchFilters | null {
	const text = query.trim().replace(/^(?:(?:please\s+)?(?:find|show(?: me)?|look for)\s+|where is\s+)?(?:the\s+)?/i, "");
	const senderFirst = DATED_SENDER.exec(text);
	const simple = DATED_SENTENCE.exec(text);
	if (!senderFirst && !simple) return null;
	const [, topic, sender, part, month, statedYear] = senderFirst ?? [null, simple![1], null, simple![2], simple![3], simple![4]];
	const words = `${topic} ${sender ?? ""}`.match(/[\p{L}\p{N}]+/gu) ?? [];
	const extension = words.find((word) => /^(?:pdf|docx|xlsx|pptx)$/i.test(word));
	const terms = [...new Set(words.filter((word) => word !== extension && !/^(?:a|an|the|of|for|and|to)$/i.test(word)))];
	if (!terms.length || terms.length > AI_SEARCH_INTERPRETER_LIMITS.modelValuesPerField) return null;
	const monthIndex = MONTHS.indexOf(month!.toLowerCase());
	const [currentYear, currentMonth] = localDate.split("-").map(Number);
	if (!currentYear || !currentMonth) return null;
	const year = statedYear ? Number(statedYear) : currentYear - Number(monthIndex + 1 > currentMonth);
	const window = part?.toLowerCase();
	const after = new Date(Date.UTC(year, monthIndex, window === "late" ? 21 : window === "mid" ? 11 : 1));
	const before = new Date(Date.UTC(year, monthIndex + (window === "early" || window === "mid" ? 0 : 1), window === "early" ? 11 : window === "mid" ? 21 : 1));
	return parseAiSearchFilters({
		terms, phrases: [], from: [], to: [], subject: [], filename: extension ? [`.${extension.toLowerCase()}`] : [],
		folders: [], isRead: null, hasAttachment: Boolean(extension),
		after: after.toISOString().slice(0, 10), before: before.toISOString().slice(0, 10),
	});
}
const ACTIVE_MARKUP =
	/<\/?[a-z][^>\n]*>|(?:^|\s)[#*_`]{1,3}\S|(?:^|\n)\s{0,3}(?:[-+*]\s|\d+\.\s|>\s|```|~~~)|\[[^\]\n]+\]\([^\)\n]+\)/im;

function byteLength(value: string): number {
	return encoder.encode(value).byteLength;
}

function boundedCatalogText(
	value: unknown,
	label: string,
	maxChars: number,
	options: { identifier?: boolean } = {},
): string {
	if (
		typeof value !== "string" ||
		!value ||
		value !== value.trim() ||
		value !== value.normalize("NFC") ||
		containsUnsafeAiSearchText(value) ||
		ACTIVE_MARKUP.test(value) ||
		(options.identifier && !/^[A-Za-z0-9._-]+$/u.test(value)) ||
		Array.from(value).length > maxChars ||
		byteLength(value) > maxChars * 4
	) {
		throw new Error(`${label} is invalid`);
	}
	return value;
}

function catalogEntries(value: unknown, label: string): AiSearchCatalogEntry[] {
	if (!Array.isArray(value)) throw new Error(`${label} catalog is invalid`);
	const entries = value.map((entry) => {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
			throw new Error(`${label} catalog is invalid`);
		}
		const record = entry as Record<string, unknown>;
		return {
			id: boundedCatalogText(
				record.id,
				`${label} ID`,
				AI_SEARCH_INTERPRETER_LIMITS.catalogIdChars,
				{ identifier: true },
			),
			name: boundedCatalogText(
				record.name,
				`${label} name`,
				AI_SEARCH_INTERPRETER_LIMITS.catalogNameChars,
			),
		};
	});
	if (new Set(entries.map(({ id }) => id)).size !== entries.length) {
		throw new Error(`${label} catalog contains duplicate IDs`);
	}
	return entries.sort((left, right) => {
		if (left.id !== right.id) return left.id < right.id ? -1 : 1;
		if (left.name === right.name) return 0;
		return left.name < right.name ? -1 : 1;
	});
}

export function normalizeAiSearchCatalog(value: unknown): AiSearchCatalog {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error("Search catalog is invalid");
	}
	const record = value as Record<string, unknown>;
	if (Object.keys(record).length !== 1 || !("folders" in record)) {
		throw new Error("Search catalog is invalid");
	}
	const catalog = { folders: catalogEntries(record.folders, "Folder") };
	if (catalog.folders.length > AI_SEARCH_INTERPRETER_LIMITS.catalogEntries) {
		throw new Error("Search catalog exceeds its safe bound");
	}
	return catalog;
}

async function sha256(value: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
	return Array.from(new Uint8Array(digest), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
}

export async function snapshotAiSearchCatalog(
	value: unknown,
): Promise<AiSearchCatalogSnapshot> {
	const catalog = normalizeAiSearchCatalog(value);
	return {
		catalog,
		fingerprint: `asic:v1:${await sha256(JSON.stringify({ version: 1, catalog }))}`,
	};
}

export function localDateForTimezone(now: number, timezone: string): string {
	const parts = new Intl.DateTimeFormat("en-CA", {
		timeZone: timezone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	}).formatToParts(new Date(now));
	const values = new Map(parts.map((part) => [part.type, part.value]));
	const date = `${values.get("year")}-${values.get("month")}-${values.get("day")}`;
	if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
		throw new Error("Search local date is unavailable");
	}
	return date;
}

const SYSTEM_POLICY = `Translate the user's request into a Search v2 plan. Your role is to produce the plan. Return a single compact JSON object, starting with { and ending with }.

For a supported request, set "status" to "ready" and include "filters". Include a field only when the user requested that constraint. The fields are terms, phrases, from, to, subject, filename and folders (arrays of strings), isRead (boolean), hasAttachment (true for attachment searches), and after and before (YYYY-MM-DD). Use literal content words for terms. Terms combine with AND. Multiple values in from, to, subject, filename or folders combine with OR.

Use localDate for relative dates. Last month is the full previous calendar month, from its first day to the first day of this month. Use extensions such as ".xlsx" in filename. Set "folders" to [] for an unscoped search. When the request names a folder, put the id of that entry of folderCatalog in "folders". Use {"status":"unsupported"} for requests outside these filters and {"status":"ambiguous"} for competing material interpretations.

Example with localDate 2026-04-15 and the request "show spreadsheets from last month":
{"status":"ready","filters":{"filename":[".xlsx"],"hasAttachment":true,"after":"2026-03-01","before":"2026-04-01","folders":[]}}`;

export function buildAiSearchInterpreterModelMessages(input: {
	intent: string;
	timezone: string;
	localDate: string;
	catalog: AiSearchCatalog;
}): AiSearchInterpreterModelMessage[] {
	if (SYSTEM_POLICY.length > AI_SEARCH_INTERPRETER_LIMITS.modelSystemChars) {
		throw new Error("Search interpreter system policy exceeds its safe bound");
	}
	const context = wrapUntrustedAiContext(
		JSON.stringify({
			intent: input.intent,
			timezone: input.timezone,
			localDate: input.localDate,
			folderCatalog: input.catalog.folders,
		}),
		{
			label: "SEARCH_INTERPRETATION_INPUT",
			maxChars: AI_SEARCH_INTERPRETER_LIMITS.modelUntrustedChars,
			truncate: false,
		},
	);
	const messages: AiSearchInterpreterModelMessage[] = [
		{ role: "system", content: SYSTEM_POLICY },
		{ role: "user", content: context },
	];
	if (byteLength(JSON.stringify(messages)) > AI_SEARCH_INTERPRETER_LIMITS.modelSerializedBytes) {
		throw new Error("Search interpreter model envelope exceeds its safe bound");
	}
	return messages;
}

const filtersSchema = z.object({
	terms: z.array(z.string()),
	phrases: z.array(z.string()),
	from: z.array(z.string()),
	to: z.array(z.string()),
	subject: z.array(z.string()),
	filename: z.array(z.string()),
	folders: z.array(z.string()),
	isRead: z.boolean().nullable(),
	hasAttachment: z.boolean(),
	after: z.string().nullable(),
	before: z.string().nullable(),
}).strict();
const modelOutputSchema = z.discriminatedUnion("status", [
	z.object({ status: z.literal("ambiguous") }).strict(),
	z.object({ status: z.literal("unsupported") }).strict(),
	z.object({
		status: z.literal("ready"),
		filters: filtersSchema,
	}).strict(),
]);

export class AiSearchInterpreterValidationError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "AiSearchInterpreterValidationError";
	}
}

function readyResponse(
	filters: AiSearchFilters,
	state: "generated" | "cached",
): AiSearchInterpreterResponse {
	const query = serializeAiSearchFilters(filters);
	const parsed = parseSearchQuery(query);
	buildMailSearchPlan({
		...(parsed.terms.length ? { terms: parsed.terms } : {}),
		...(parsed.phrases.length ? { phrases: parsed.phrases } : {}),
		...(parsed.from ? { from: parsed.from } : {}),
		...(parsed.to ? { to: parsed.to } : {}),
		...(parsed.subject ? { subject: parsed.subject } : {}),
		...(parsed.filename ? { filename: parsed.filename } : {}),
		...(parsed.folder ? { folder: parsed.folder } : {}),
		...(parsed.date_start ? { date_start: parsed.date_start } : {}),
		...(parsed.date_end ? { date_end: parsed.date_end } : {}),
		...(parsed.is_read !== undefined ? { is_read: parsed.is_read } : {}),
		...(parsed.has_attachment ? { has_attachment: true } : {}),
		page: 1,
		limit: 25,
	});
	return parseAiSearchInterpreterResponse({
		state,
		query,
		filters,
		requiresReview: true,
	});
}

function parseModelValue(
	value: unknown,
	catalog: AiSearchCatalog,
	state: "generated" | "cached",
): ParsedAiSearchInterpreterModelOutput {
	const decoded = modelOutputSchema.safeParse(value);
	if (!decoded.success) {
		throw new AiSearchInterpreterValidationError(
			"Search interpreter output has an invalid structure",
		);
	}
	if (decoded.data.status !== "ready") {
		return {
			modelOutput: decoded.data,
			response: { state: decoded.data.status },
		};
	}
	let filters: AiSearchFilters;
	try {
		filters = parseAiSearchFilters(decoded.data.filters);
	} catch {
		throw new AiSearchInterpreterValidationError(
			"Search interpreter filters are invalid",
		);
	}
	for (const value of [
		...filters.terms,
		...filters.phrases,
		...filters.from,
		...filters.to,
		...filters.subject,
		...filters.filename,
	]) {
		if (ACTIVE_MARKUP.test(value)) {
			throw new AiSearchInterpreterValidationError(
				"Search interpreter filters contain active markup",
			);
		}
	}
	const folderIds = new Set(catalog.folders.map(({ id }) => id));
	if (filters.folders.some((id) => !folderIds.has(id))) {
		throw new AiSearchInterpreterValidationError(
			"Search interpreter references an unknown folder",
		);
	}
	let response: AiSearchInterpreterResponse;
	try {
		response = readyResponse(filters, state);
	} catch {
		throw new AiSearchInterpreterValidationError(
			"Search interpreter output cannot produce a valid Search v2 plan",
		);
	}
	return {
		modelOutput: { status: "ready", filters },
		response,
	};
}

export function parseAiSearchInterpreterModelOutput(
	raw: string,
	catalog: AiSearchCatalog,
	state: "generated" | "cached" = "generated",
): ParsedAiSearchInterpreterModelOutput {
	if (typeof raw !== "string" || byteLength(raw) > AI_SEARCH_INTERPRETER_LIMITS.modelOutputBytes) {
		throw new AiSearchInterpreterValidationError(
			"Search interpreter output is oversized",
		);
	}
	let value: unknown;
	try {
		value = parseModelJson(raw);
	} catch {
		throw new AiSearchInterpreterValidationError(
			"Search interpreter output is malformed JSON",
		);
	}
	return parseModelValue(completeSearchModelFilters(value), catalog, state);
}

export function parseCachedAiSearchInterpreterModelOutput(
	value: unknown,
	catalog: AiSearchCatalog,
): ParsedAiSearchInterpreterModelOutput {
	return parseModelValue(value, catalog, "cached");
}

export function validateSearchInterpretation(
	output: ParsedAiSearchInterpreterModelOutput,
	input: { intent: string; localDate: string; catalog: AiSearchCatalog },
) {
	if (output.modelOutput.status !== "ready") return output.response;
	const { filters } = output.modelOutput;
	const intent = input.intent.normalize("NFC").toLowerCase();
	const appears = (value: string) => intent.includes(value.normalize("NFC").toLowerCase());
	const sourceText = [...filters.terms, ...filters.phrases, ...filters.from, ...filters.to, ...filters.subject];
	const badText = sourceText.some((value) => !appears(value));
	const requestedFolders = input.catalog.folders.filter(({ name, id }) => appears(name) || appears(id));
	const folders = requestedFolders.length ? filters.folders : [];
	const badFolder = folders.some((id) => !requestedFolders.some((row) => row.id === id));
	const extensions: Record<string, RegExp> = { ".xlsx": /\b(?:spreadsheet|excel)s?\b/iu, ".pdf": /\bpdfs?\b/iu,
		".docx": /\bword documents?\b/iu, ".pptx": /\b(?:powerpoint|presentation)s?\b/iu };
	const badFile = filters.filename.some((name) => !appears(name) && !extensions[name]?.test(intent));
	if (badText || badFolder || badFile) return { state: "ambiguous" as const };
	const lastMonth = /\b(?:last|previous) month\b/iu.test(intent);
	if (lastMonth) {
		const [year, month] = input.localDate.split("-").map(Number);
		if (!year || !month) return { state: "ambiguous" as const };
		const from = new Date(Date.UTC(year, month - 2, 1)).toISOString().slice(0, 10);
		const to = new Date(Date.UTC(year, month - 1, 1)).toISOString().slice(0, 10);
		return readyResponse({ ...filters, folders, after: from, before: to }, output.response.state === "cached" ? "cached" : "generated");
	} else if (filters.after || filters.before) {
		const computed = interpretDatedFileQuery(input.intent, input.localDate) ?? interpretDatedMailQuery(input.intent, input.localDate);
		const grounded = (date: string | null, expected?: string | null) => date === null || appears(date) || date === expected;
		if (!grounded(filters.after, computed?.after) || !grounded(filters.before, computed?.before)) return { state: "ambiguous" as const };
	}
	return readyResponse({ ...filters, folders }, output.response.state === "cached" ? "cached" : "generated");
}

function completeSearchModelFilters(value: unknown) {
	if (!value || typeof value !== "object" || !("status" in value) || value.status !== "ready"
		|| !("filters" in value) || !value.filters || typeof value.filters !== "object" || Array.isArray(value.filters)) {
		return value;
	}
	const fields = value.filters as Record<string, unknown>;
	const completed = Object.fromEntries([
		...["terms", "phrases", "from", "to", "subject", "filename", "folders"].map((key) => [key, fields[key] ?? []]),
		...["isRead", "after", "before"].map((key) => [key, fields[key] ?? null]),
	]);
	completed.hasAttachment = fields.hasAttachment ?? false;
	if (Array.isArray(completed.filename)) {
		completed.filename = completed.filename.map((name: unknown) =>
			typeof name === "string" && /^\*\.[a-z0-9]{2,6}$/i.test(name) ? name.slice(1) : name,
		);
	}
	return { status: "ready", filters: completed };
}

/** Ordinary keywords and explicit operators already have a deterministic parser. */
export function isPlainLanguageMailSearch(query: string) {
	const text = query.trim();
	if (/\b(?:from|to|cc|bcc|subject|has|is|after|before|folder|filename):/i.test(text)) return false;
	return FILE_QUERY.test(text) || DATED_SENTENCE.test(text) || DATED_SENDER.test(text) || /^(?:please\s+)?(?:find|show(?: me)?|look for|where (?:is|are)|what (?:did|was|were)|do (?:we|i) have|any|all)\b/i.test(text) ||
		/\b(?:last (?:week|month|year)|(?:weeks?|months?|years?) ago|sent (?:by|from)|with (?:a |an )?attachments?)\b/i.test(text) ||
		/^(?:فين|أين|اعرض|ابحث|وريني|دور\s+على)/u.test(text);
}
