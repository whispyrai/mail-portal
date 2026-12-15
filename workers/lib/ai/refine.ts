import { z } from "zod";
import type { Env } from "../../types.ts";
import { REFINE_PROMPT } from "../prompts.ts";
import { plainDraftText } from "./draft-format.ts";
import { draftLanguage, draftLanguageMatches, type DraftLanguage } from "./draft-language.ts";
import { runAiFrame } from "./frame.ts";

export type RefineAction = "shorter" | "warmer" | "more-formal" | "arabic" | "english";

// Full names only: "may", "sat" or "wed" as words would read as dates.
const WEEKDAYS: [string, RegExp][] = [
	["sunday", /\bsunday\b|الأحد|الاحد/giu], ["monday", /\bmonday\b|الاثنين|الإثنين|الاتنين/giu],
	["tuesday", /\btuesday\b|الثلاثاء/giu], ["wednesday", /\bwednesday\b|الأربعاء|الاربعاء/giu],
	["thursday", /\bthursday\b|الخميس/giu], ["friday", /\bfriday\b|الجمعة|الجمعه/giu], ["saturday", /\bsaturday\b|السبت/giu],
];
const MONTHS: [string, RegExp][] = [
	["1", /\bjanuary\b|يناير/giu], ["2", /\bfebruary\b|فبراير/giu], ["3", /\bmarch\b|مارس/giu], ["4", /\bapril\b|أبريل|ابريل/giu],
	["5", /\bmay\s+\d|\d\s+may\b|مايو/giu], ["6", /\bjune\b|يونيو/giu], ["7", /\bjuly\b|يوليو/giu], ["8", /\baugust\b|أغسطس|اغسطس/giu],
	["9", /\bseptember\b|سبتمبر/giu], ["10", /\boctober\b|أكتوبر|اكتوبر/giu], ["11", /\bnovember\b|نوفمبر/giu], ["12", /\bdecember\b|ديسمبر/giu],
];
const RELATIVE: [string, RegExp][] = [
	["today", /\btoday\b|النهارده|النهاردة/giu], ["tomorrow", /\btomorrow\b|بكرة|بكره|غدا|غداً/giu],
	["yesterday", /\byesterday\b|امبارح|إمبارح/giu], ["next week", /\bnext week\b|الأسبوع الجاي|الاسبوع الجاي|الأسبوع القادم/giu],
];

/**
 * The checkable facts of a text, in a form that survives translation: every number and percentage (Arabic-Indic
 * digits read as Western), link, address, weekday, month and relative day. A rewrite of the owner's text may drop some; it may add none.
 */
export function factTokens(text: string) {
	const western = text.replace(/[٠-٩]/gu, (digit) => String(digit.charCodeAt(0) - 0x660)).replace(/[۰-۹]/gu, (digit) => String(digit.charCodeAt(0) - 0x6f0));
	const tokens = new Set<string>();
	const links = western.match(/(?:https?:\/\/|www\.)[^\s<>()]+|[^\s<>()@]+@[\w-]+(?:\.[\w-]+)+/giu) ?? [];
	for (const link of links) tokens.add(`link:${link.toLowerCase().replace(/[.,;:!?)]+$/u, "")}`);
	const rest = links.reduce((value, link) => value.replace(link, " "), western);
	// A percentage is its own fact: "Growth 80 EGP" rewritten as "80% growth" changes what the 80 is.
	for (const [, number, percent] of rest.matchAll(/(\d+(?:[.,]\d+)*)(\s*(?:%|٪|per\s?cent\b|في الم[يئ]ة|بالم[يئ]ة))?/giu)) {
		tokens.add(`number:${number!.replace(/,(?=\d{3}\b)/gu, "")}${percent ? "%" : ""}`);
	}
	for (const [name, pattern] of [...WEEKDAYS, ...MONTHS.map(([month, regex]) => [`month ${month}`, regex] as [string, RegExp]), ...RELATIVE]) {
		if (pattern.test(rest)) tokens.add(`day:${name}`);
		pattern.lastIndex = 0;
	}
	return tokens;
}

const output = z.object({ text: z.string().trim().min(1).max(5000) });

/** The owner's selected words rewritten as asked: free wording, checked in code to carry no fact the original lacks. */
export async function refineText(env: Env, identity: { mailboxId: string; actorUserId: string }, input: {
	action: RefineAction; text: string; model?: string; signal?: AbortSignal; defer?: (work: Promise<unknown>) => void;
}) {
	const language: DraftLanguage = input.action === "arabic" ? "Arabic" : input.action === "english" ? "English" : draftLanguage(input.text);
	const allowed = factTokens(input.text);
	return runAiFrame(env, { feature: "draft_refinement", ...identity }, {
		prompt: REFINE_PROMPT,
		pack: { action: input.action, language, text: input.text },
		model: input.model, signal: input.signal, defer: input.defer, maxTokens: 900,
		decode: (raw) => {
			const text = plainDraftText(output.parse(raw).text);
			if (/[{}\p{Bidi_Control}]/u.test(text) || !draftLanguageMatches(text, language)) throw new Error("Rewrite is not in the asked language");
			const added = [...factTokens(text)].filter((token) => !allowed.has(token));
			if (added.length) throw new Error("Rewrite added a fact");
			return { text, language };
		},
	});
}
