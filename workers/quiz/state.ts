import type { QuizAnswerRow, QuizAttemptRow, QuizQuestionRow, QuizRow } from "../db/quiz-schema.ts";
import type { Env } from "../types.ts";
import type { QuizAnswer, QuizQuestion, QuizReview, QuizSummary } from "../../shared/quiz.ts";
import { gradeMcqAnswer, scoreFromAwards } from "./grading.ts";
import { jsonIds, parseCorrect, parseOptions, parseSelected } from "./queries.ts";
import { SEED_QUIZZES } from "./seed.ts";

export function summary(quiz: QuizRow, questions: QuizQuestionRow[]): QuizSummary {
	return {
		id: quiz.id,
		title: { en: quiz.title_en, ar: quiz.title_ar },
		questionCount: questions.length,
		minutes: Math.max(1, Math.round(questions.reduce((seconds, q) => seconds + (q.type === "short" ? 120 : 45), 0) / 60)),
	};
}

export function publicQuestion(q: QuizQuestionRow): QuizQuestion {
	return {
		id: q.id,
		type: q.type,
		title: { en: q.title_en, ar: q.title_ar },
		prompt: { en: q.prompt_en, ar: q.prompt_ar },
		options: parseOptions(q).map(({ id, en, ar }) => ({ id, en, ar })),
	};
}

export function publicAnswer(answer: QuizAnswerRow | undefined): QuizAnswer {
	return { selected: answer ? parseSelected(answer) : [], text: answer?.text_answer ?? "" };
}

export function reviewQuestion(q: QuizQuestionRow, answer: QuizAnswerRow | undefined): QuizReview {
	return {
		...publicQuestion(q),
		correct: parseCorrect(q),
		alsoAccepted: jsonIds(q.also_accept_json),
		explanation: { en: q.explanation_en, ar: q.explanation_ar },
		points: q.points,
		award: answer?.awarded_points ?? null,
		note: answer?.grader_note ?? null,
		answer: publicAnswer(answer),
	};
}

export async function ensureQuizSeeds(env: Env) {
	const rows = await env.DB.prepare("SELECT key FROM quizzes").all<{ key: string }>();
	const keys = new Set(rows.results.map((row) => row.key));
	for (const seed of SEED_QUIZZES) {
		if (keys.has(seed.key)) continue;
		const now = Date.now();
		const id = `quiz_${crypto.randomUUID()}`;
		const quiz = env.DB.prepare(`
			INSERT INTO quizzes (id, key, title_en, title_ar, description_en, description_ar, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(key) DO NOTHING
		`).bind(id, seed.key, seed.title.en, seed.title.ar, seed.description.en, seed.description.ar, now, now);
		const questions = seed.questions.map((q) => env.DB.prepare(`
			INSERT INTO quiz_questions (id, quiz_id, position, type, points, title_en, title_ar,
				prompt_en, prompt_ar, options_json, correct_json, explanation_en, explanation_ar,
				rubric_en, rubric_ar, created_at, updated_at)
			SELECT ?, id, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM quizzes WHERE id = ?
		`).bind(
			`qq_${crypto.randomUUID()}`, q.position, q.type, q.points, q.title.en, q.title.ar,
			q.prompt.en, q.prompt.ar, q.options ? JSON.stringify(q.options) : null,
			q.correct ? JSON.stringify(q.correct) : null, q.explanation?.en ?? "", q.explanation?.ar ?? "",
			q.rubric?.en ?? "", q.rubric?.ar ?? "", now, now, id,
		));
		await env.DB.batch([quiz, ...questions]);
	}
}

export function markChoice(q: QuizQuestionRow, selected: string[]) {
	const correct = parseCorrect(q);
	const alternatives = jsonIds(q.also_accept_json);
	const pickedAlternatives = selected.filter((id) => alternatives.includes(id));
	if (q.type === "single" && selected.length === 1 && pickedAlternatives.length) {
		return { awarded: q.points, isCorrect: true };
	}
	const original = gradeMcqAnswer({ id: q.id, type: q.type, points: q.points, correct }, selected);
	const amended = gradeMcqAnswer(
		{ id: q.id, type: q.type, points: q.points, correct: [...correct, ...pickedAlternatives] },
		selected,
	);
	return original.awarded > amended.awarded ? original : amended;
}

export function scoreUpdate(
	env: Env,
	attempt: QuizAttemptRow,
	questions: QuizQuestionRow[],
	awards: Record<string, number | null>,
	submittedAt = attempt.submitted_at,
) {
	const score = scoreFromAwards(questions, awards);
	return env.DB.prepare(`
		UPDATE quiz_attempts SET status = ?, submitted_at = ?,
			mcq_score = ?, mcq_max = ?, short_score = ?, short_max = ?, total_score = ?, total_max = ?,
			updated_at = MAX(updated_at + 1, ?)
		WHERE id = ?
	`).bind(
		score.allShortGraded ? "graded" : "submitted", submittedAt, score.mcqScore, score.mcqMax,
		score.allShortGraded ? score.shortScore : null, score.shortMax,
		score.allShortGraded ? score.totalScore : null, score.totalMax, Date.now(), attempt.id,
	);
}

export async function writeQuiz(
	env: Env,
	quiz: QuizRow,
	statements: D1PreparedStatement[],
	draft?: QuizAttemptRow,
) {
	const guardDraft = draft ? "AND EXISTS (SELECT 1 FROM quiz_attempts WHERE id = ? AND updated_at = ?)" : "";
	const lock = env.DB.prepare(`
		UPDATE quizzes SET updated_at = CASE WHEN updated_at = ? ${guardDraft}
			THEN MAX(updated_at + 1, ?) ELSE NULL END WHERE id = ?
	`).bind(quiz.updated_at, ...(draft ? [draft.id, draft.updated_at] : []), Date.now(), quiz.id);
	try {
		await env.DB.batch([lock, ...statements]);
		return true;
	} catch (error) {
		if (String(error).includes("NOT NULL constraint failed: quizzes.updated_at") ||
			String((error as Error).cause).includes("NOT NULL constraint failed: quizzes.updated_at")) return false;
		throw error;
	}
}
