import { Hono } from "hono";
import { z } from "zod";
import type { AvailableQuiz, QuizSession } from "../../shared/quiz.ts";
import type { SessionClaims } from "../lib/auth.ts";
import { quizFeatureOn } from "../lib/features.ts";
import type { Env } from "../types.ts";
import { getAnswers, getAttempt, getQuizById, listQuestions, listQuizzes, parseOptions } from "./queries.ts";
import { markChoice, publicAnswer, publicQuestion, reviewQuestion, scoreUpdate, summary, writeQuiz } from "./state.ts";

export type QuizEnv = { Bindings: Env; Variables: { session?: SessionClaims } };

export const quizRoutes = new Hono<QuizEnv>();

quizRoutes.use("*", async (c, next) => {
	if (!quizFeatureOn(c.env)) return c.json({ error: "Quizzes are unavailable." }, 404);
	if (!c.get("session")) return c.json({ error: "Sign in to open Quizzes." }, 401);
	if (c.get("session")?.role !== "AGENT") return c.json({ error: "Manage quizzes from Team." }, 403);
	await next();
});

quizRoutes.get("/", async (c) => {
	const person = c.get("session")!.sub;
	const all = await listQuizzes(c.env);
	const entries = await Promise.all(all.map(async (quiz): Promise<AvailableQuiz | null> => {
		const attempt = await getAttempt(c.env, quiz.id, person);
		if (!attempt && quiz.status !== "open") return null;
		if (attempt?.status === "in_progress" && quiz.status !== "open") return null;
		return {
			...summary(quiz, await listQuestions(c.env, quiz.id)),
			status: attempt?.status === "in_progress" ? "in_progress"
				: attempt ? (quiz.results_released_at && attempt.status === "graded" ? "released" : "submitted")
				: "ready",
		};
	}));
	return c.json({ quizzes: entries.filter((entry) => entry !== null) });
});

quizRoutes.get("/:quizId", async (c) => {
	const quiz = await getQuizById(c.env, c.req.param("quizId"));
	if (!quiz) return c.json({ error: "Quiz could not be found." }, 404);
	const attempt = await getAttempt(c.env, quiz.id, c.get("session")!.sub);
	if (!attempt && quiz.status !== "open") return c.json({ error: "This quiz is closed." }, 404);

	const questions = await listQuestions(c.env, quiz.id);
	const base = { quiz: summary(quiz, questions) };
	if (!attempt) return c.json<QuizSession>({ ...base, state: "ready" });
	if (attempt.status === "in_progress" && quiz.status !== "open") return c.json<QuizSession>({ ...base, state: "paused" });
	if (attempt.status !== "in_progress" && !(quiz.results_released_at && attempt.status === "graded")) {
		return c.json<QuizSession>({ ...base, state: "submitted" });
	}

	const answers = new Map((await getAnswers(c.env, attempt.id)).map((answer) => [answer.question_id, answer]));
	if (attempt.status === "in_progress") {
		return c.json<QuizSession>({
			...base, state: "taking", questions: questions.map(publicQuestion),
			answers: Object.fromEntries([...answers].map(([id, answer]) => [id, publicAnswer(answer)])),
		});
	}
	return c.json<QuizSession>({
		...base, state: "released", score: attempt.total_score ?? 0, total: attempt.total_max ?? 0,
		questions: questions.map((question) => reviewQuestion(question, answers.get(question.id))),
	});
});

quizRoutes.post("/:quizId/start", async (c) => {
	const quizId = c.req.param("quizId");
	const userId = c.get("session")!.sub;
	const now = Date.now();
	await c.env.DB.prepare(`
		INSERT INTO quiz_attempts (id, quiz_id, user_id, started_at, created_at, updated_at)
		SELECT ?, id, ?, ?, ?, ? FROM quizzes WHERE id = ? AND status = 'open' AND results_released_at IS NULL
		ON CONFLICT(quiz_id, user_id) DO NOTHING
	`).bind(`att_${crypto.randomUUID()}`, userId, now, now, now, quizId).run();
	if (!(await getAttempt(c.env, quizId, userId))) return c.json({ error: "This quiz is closed." }, 409);
	return c.json({ started: true });
});

const answerBody = z.object({ selected: z.array(z.string()).max(50), text: z.string().max(20_000) });

quizRoutes.put("/:quizId/answers/:questionId", async (c) => {
	const { quizId, questionId } = c.req.param();
	const userId = c.get("session")!.sub;
	const question = (await listQuestions(c.env, quizId)).find((q) => q.id === questionId);
	if (!question) return c.json({ error: "Question could not be found." }, 404);
	const input = answerBody.safeParse(await c.req.json().catch(() => null));
	if (!input.success) return c.json({ error: "The answer could not be saved." }, 400);

	const options = new Set(parseOptions(question).map((option) => option.id));
	const selected = [...new Set(input.data.selected)];
	if (question.type !== "short" && (selected.some((id) => !options.has(id)) || (question.type === "single" && selected.length > 1))) {
		return c.json({ error: "Choose an option shown on the quiz." }, 400);
	}
	const now = Date.now();
	const saved = await c.env.DB.batch([
		c.env.DB.prepare(`
			INSERT INTO quiz_answers (id, attempt_id, question_id, selected_json, text_answer, created_at, updated_at)
			SELECT ?, a.id, ?, ?, ?, ?, ? FROM quiz_attempts a JOIN quizzes q ON q.id = a.quiz_id
			WHERE a.quiz_id = ? AND a.user_id = ? AND a.status = 'in_progress' AND q.status = 'open'
			ON CONFLICT(attempt_id, question_id) DO UPDATE SET selected_json = excluded.selected_json,
				text_answer = excluded.text_answer, updated_at = excluded.updated_at
		`).bind(
			`ans_${crypto.randomUUID()}`, questionId, question.type === "short" ? null : JSON.stringify(selected),
			question.type === "short" ? input.data.text : null, now, now, quizId, userId,
		),
		c.env.DB.prepare(`
			UPDATE quiz_attempts SET updated_at = MAX(updated_at + 1, ?)
			WHERE quiz_id = ? AND user_id = ? AND status = 'in_progress'
				AND EXISTS (SELECT 1 FROM quizzes WHERE id = ? AND status = 'open')
		`).bind(now, quizId, userId, quizId),
	]);
	if (!saved[0].meta.changes) return c.json({ error: "This attempt is no longer open for answers." }, 409);
	return c.json({ saved: true });
});

quizRoutes.post("/:quizId/submit", async (c) => {
	const quiz = await getQuizById(c.env, c.req.param("quizId"));
	if (!quiz) return c.json({ error: "Quiz could not be found." }, 404);
	const attempt = await getAttempt(c.env, quiz.id, c.get("session")!.sub);
	if (attempt && attempt.status !== "in_progress") return c.json({ submitted: true });
	if (!attempt || quiz.status !== "open") return c.json({ error: "This attempt is no longer open." }, 409);

	const [questions, answers] = await Promise.all([listQuestions(c.env, quiz.id), getAnswers(c.env, attempt.id)]);
	const byQuestion = new Map(answers.map((answer) => [answer.question_id, publicAnswer(answer)]));
	const awards: Record<string, number | null> = {};
	const now = Date.now();
	const marks = questions.map((question) => {
		const answer = byQuestion.get(question.id);
		const short = question.type === "short";
		const mark = short ? null : markChoice(question, answer?.selected ?? []);
		awards[question.id] = mark?.awarded ?? null;
		return c.env.DB.prepare(`
			INSERT INTO quiz_answers (id, attempt_id, question_id, selected_json, text_answer,
				awarded_points, is_correct, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(attempt_id, question_id) DO UPDATE SET awarded_points = excluded.awarded_points,
				is_correct = excluded.is_correct, updated_at = excluded.updated_at
		`).bind(
			`ans_${crypto.randomUUID()}`, attempt.id, question.id, short ? null : JSON.stringify(answer?.selected ?? []),
			short ? answer?.text ?? null : null, mark?.awarded ?? null, mark ? Number(mark.isCorrect) : null, now, now,
		);
	});
	const saved = await writeQuiz(c.env, quiz, [...marks, scoreUpdate(c.env, attempt, questions, awards, now)], attempt);
	if (!saved) {
		const current = await getAttempt(c.env, quiz.id, attempt.user_id);
		if (current && current.status !== "in_progress") return c.json({ submitted: true });
		return c.json({ error: "Your attempt changed. Try submitting again." }, 409);
	}
	return c.json({ submitted: true });
});
