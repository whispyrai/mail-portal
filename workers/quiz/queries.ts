import { mailboxDisplayName } from "../lib/mailbox-display-name.ts";
import { drizzle } from "drizzle-orm/d1";
import { and, asc, eq } from "drizzle-orm";
import * as quizSchema from "../db/quiz-schema.ts";
import type { QuizAnswerRow, QuizAttemptRow, QuizQuestionRow, QuizRow } from "../db/quiz-schema.ts";
import type { Env } from "../types.ts";
import type { SeedOption } from "./seed.ts";
const { quizzes, quizQuestions, quizAttempts, quizAnswers } = quizSchema;

function db(env: Env) {
	return drizzle(env.DB, { schema: quizSchema });
}

export function parseOptions(row: QuizQuestionRow): SeedOption[] {
	if (!row.options_json) return [];
	try {
		const v = JSON.parse(row.options_json);
		return Array.isArray(v) ? (v as SeedOption[]) : [];
	} catch {
		return [];
	}
}

export function parseCorrect(row: QuizQuestionRow): string[] {
	if (!row.correct_json) return [];
	try {
		const v = JSON.parse(row.correct_json);
		return Array.isArray(v) ? v.map(String) : [];
	} catch {
		return [];
	}
}

/** Parse a JSON string-array column ('["a","c"]') into ids; [] on null/garbage. */
export function jsonIds(json: string | null): string[] {
	if (!json) return [];
	try {
		const v = JSON.parse(json);
		return Array.isArray(v) ? v.map(String) : [];
	} catch {
		return [];
	}
}

export function parseSelected(row: QuizAnswerRow): string[] {
	return jsonIds(row.selected_json);
}

export async function listQuizzes(env: Env): Promise<QuizRow[]> {
	return db(env).select().from(quizzes).orderBy(asc(quizzes.key)).all();
}


export async function getQuizById(env: Env, id: string): Promise<QuizRow | undefined> {
	return db(env).select().from(quizzes).where(eq(quizzes.id, id)).get();
}

export async function getQuizByKey(env: Env, key: string): Promise<QuizRow | undefined> {
	return db(env).select().from(quizzes).where(eq(quizzes.key, key)).get();
}

export async function listQuestions(env: Env, quizId: string): Promise<QuizQuestionRow[]> {
	return db(env)
		.select()
		.from(quizQuestions)
		.where(eq(quizQuestions.quiz_id, quizId))
		.orderBy(asc(quizQuestions.position))
		.all();
}

export async function getAttempt(env: Env, quizId: string, userId: string): Promise<QuizAttemptRow | undefined> {
	return db(env)
		.select()
		.from(quizAttempts)
		.where(and(eq(quizAttempts.quiz_id, quizId), eq(quizAttempts.user_id, userId)))
		.get();
}

export async function getAnswers(env: Env, attemptId: string): Promise<QuizAnswerRow[]> {
	return db(env).select().from(quizAnswers).where(eq(quizAnswers.attempt_id, attemptId)).all();
}

export async function listAttempts(env: Env, quizId: string): Promise<QuizAttemptRow[]> {
	return db(env).select().from(quizAttempts).where(eq(quizAttempts.quiz_id, quizId)).all();
}

export async function getDisplayNames(env: Env, addrs: string[]): Promise<Map<string, string>> {
	const entries = await Promise.all([...new Set(addrs)].map(async (address) =>
		[address, await mailboxDisplayName(env, address)] as const));
	return new Map(entries.filter((entry): entry is readonly [string, string] => entry[1] !== null));
}
