import { Hono } from "hono";
import { z } from "zod";
import type { QuizAdminDetail, QuizAdminSummary, QuizInsight, QuizMark, QuizPerson } from "../../shared/quiz.ts";
import type { QuizAnswerRow, QuizAttemptRow, QuizQuestionRow, QuizRow } from "../db/quiz-schema.ts";
import type { Env } from "../types.ts";
import { getAnswers, getDisplayNames, getQuizById, jsonIds, listAttempts, listQuestions, listQuizzes, parseCorrect, parseSelected } from "./queries.ts";
import type { QuizEnv } from "./rep-routes.ts";
import { quizFeatureOn } from "../lib/features.ts";
import { ensureQuizSeeds, markChoice, publicQuestion, reviewQuestion, scoreUpdate, summary, writeQuiz } from "./state.ts";

async function work(env: Env, quizId: string) {
	const [questions, attempts, answers, people] = await Promise.all([
		listQuestions(env, quizId),
		listAttempts(env, quizId),
		env.DB.prepare(`
			SELECT answer.* FROM quiz_answers answer JOIN quiz_attempts attempt ON attempt.id = answer.attempt_id
			WHERE attempt.quiz_id = ?
		`).bind(quizId).all<QuizAnswerRow>(),
		env.DB.prepare(`
			SELECT id, email, mailbox_address, (role = 'AGENT' AND is_active = 1) AS eligible FROM users WHERE (role = 'AGENT' AND is_active = 1)
			OR id IN (SELECT user_id FROM quiz_attempts WHERE quiz_id = ?) ORDER BY email
		`).bind(quizId).all<{ id: string; email: string; mailbox_address: string; eligible: number }>(),
	]);
	const byAttempt = new Map<string, Map<string, QuizAnswerRow>>();
	for (const answer of answers.results) {
		let row = byAttempt.get(answer.attempt_id);
		if (!row) {
			row = new Map();
			byAttempt.set(answer.attempt_id, row);
		}
		row.set(answer.question_id, answer);
	}
	const submitted = attempts.filter((attempt) => attempt.status !== "in_progress").sort((a, b) =>
		(a.submitted_at ?? a.created_at) - (b.submitted_at ?? b.created_at) || a.id.localeCompare(b.id));
	const short = questions.filter((question) => question.type === "short");
	const unmarked = submitted.flatMap((attempt) => short.flatMap((question) => {
		const answer = byAttempt.get(attempt.id)?.get(question.id);
		return answer?.awarded_points == null ? [{ question, attempt, answer }] : [];
	}));
	return { questions, attempts, byAttempt, submitted, unmarked, people: people.results };
}

function overview(quiz: QuizRow, data: Awaited<ReturnType<typeof work>>, names: Map<string, string>): QuizAdminSummary {
	const eligible = data.people.filter((person) => person.eligible === 1);
	const ids = new Set(eligible.map((person) => person.id));
	return {
		...summary(quiz, data.questions), status: quiz.status, released: quiz.results_released_at !== null,
		submitted: data.submitted.filter((attempt) => ids.has(attempt.user_id)).length,
		eligible: eligible.map((person) => ({ email: person.email, name: names.get(person.mailbox_address) ?? person.email })),
		toMark: data.unmarked.length,
	};
}

function insight(q: QuizQuestionRow, submitted: QuizAttemptRow[], byAttempt: Map<string, Map<string, QuizAnswerRow>>): QuizInsight {
	const question = publicQuestion(q);
	const correct = parseCorrect(q);
	const alsoAccepted = jsonIds(q.also_accept_json);
	const accepted = new Set([...correct, ...alsoAccepted]);
	const picks = new Map<string, number>();
	let right = 0;
	let marked = 0;
	for (const attempt of submitted) {
		const answer = byAttempt.get(attempt.id)?.get(q.id);
		if (q.type === "short" && answer?.awarded_points == null) continue;
		marked++;
		if (q.type === "short" ? answer?.awarded_points === q.points : answer?.is_correct === 1) right++;
		for (const id of new Set(answer ? parseSelected(answer) : [])) picks.set(id, (picks.get(id) ?? 0) + 1);
	}
	const mostPicked = [...picks].filter(([id]) => !accepted.has(id)).sort((a, b) => b[1] - a[1])[0]?.[0];
	return { ...question, correct, alsoAccepted, picks: Object.fromEntries(picks), rightPercent: marked ? Math.round(right / marked * 100) : null,
		wrongOption: question.options.find((option) => option.id === mostPicked) ?? null };
}

function pendingMark(next: Awaited<ReturnType<typeof work>>["unmarked"][number] | undefined, people: { id: string; name: string; email: string }[]): QuizMark | null {
	if (!next) return null;
	const person = people.find((person) => person.id === next.attempt.user_id);
	return {
		person: person?.name ?? "",
		firstName: person && person.name !== person.email ? person.name.split(/\s+/)[0] : null,
		personId: next.attempt.user_id, question: publicQuestion(next.question),
		rubric: { en: next.question.rubric_en, ar: next.question.rubric_ar },
		answer: next.answer?.text_answer ?? "", max: next.question.points,
	};
}

export async function quizMarkQueue(env: Env, quizId: string) {
	const data = await work(env, quizId);
	const names = await getDisplayNames(env, data.people.map((person) => person.mailbox_address));
	return pendingMark(data.unmarked[0], data.people.map((person) => ({
		id: person.id, email: person.email, name: names.get(person.mailbox_address) ?? person.email,
	})));
}

export async function markShortAnswer(env: Env, quiz: QuizRow, questionId: string, personId: string, points: number, note: string) {
	const data = await work(env, quiz.id);
	const pending = data.unmarked.find(({ question, attempt }) => question.id === questionId && attempt.user_id === personId);
	if (quiz.results_released_at || !pending) return "gone";
	const { question, attempt } = pending;
	if (points < 0 || points > question.points || !Number.isInteger(points * 2)) return "invalid";
	const awards = Object.fromEntries([...data.byAttempt.get(attempt.id) ?? []].map(([id, answer]) => [id, answer.awarded_points]));
	awards[question.id] = points;
	const now = Date.now();
	const written = await writeQuiz(env, quiz, [
		env.DB.prepare(`
			INSERT INTO quiz_answers (id, attempt_id, question_id, awarded_points, grader_note, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(attempt_id, question_id) DO UPDATE SET awarded_points = excluded.awarded_points,
				grader_note = excluded.grader_note, updated_at = excluded.updated_at
		`).bind(`ans_${crypto.randomUUID()}`, attempt.id, question.id, points, note.trim() || null, now, now),
		scoreUpdate(env, attempt, data.questions, awards),
	]);
	if (!written) return "changed";
	const stored = (await getAnswers(env, attempt.id)).find((answer) => answer.question_id === question.id);
	return stored?.awarded_points === points && stored.grader_note === (note.trim() || null) ? "saved" : "changed";
}

export const adminQuizRoutes = new Hono<QuizEnv>();

adminQuizRoutes.use("*", async (c, next) => {
	if (!quizFeatureOn(c.env)) return c.json({ error: "Quizzes are unavailable." }, 404);
	if (c.get("session")?.role !== "ADMIN") return c.json({ error: "Only admins can manage quizzes." }, 403);
	await next();
});

adminQuizRoutes.get("/", async (c) => {
	await ensureQuizSeeds(c.env);
	const quizzes = await listQuizzes(c.env);
	const data = await Promise.all(quizzes.map((quiz) => work(c.env, quiz.id)));
	const names = await getDisplayNames(c.env, data.flatMap(({ people }) => people.map((person) => person.mailbox_address)));
	return c.json({ quizzes: quizzes.map((quiz, index) => overview(quiz, data[index], names)) });
});

adminQuizRoutes.get("/:quizId", async (c) => {
	const quiz = await getQuizById(c.env, c.req.param("quizId"));
	if (!quiz) return c.json({ error: "Quiz could not be found." }, 404);
	const data = await work(c.env, quiz.id);
	const names = await getDisplayNames(c.env, data.people.map((person) => person.mailbox_address));
	const attempts = new Map(data.attempts.map((attempt) => [attempt.user_id, attempt]));
	const people: QuizPerson[] = data.people.map((person): QuizPerson => {
		const attempt = attempts.get(person.id);
		const answers = attempt ? [...data.byAttempt.get(attempt.id)?.values() ?? []] : [];
		return {
			id: person.id, email: person.email, name: names.get(person.mailbox_address) ?? person.email,
			status: attempt?.status ?? "not_started",
			answered: answers.filter((answer) => answer.text_answer?.trim() || parseSelected(answer).length).length,
			score: attempt?.status === "graded" ? attempt.total_score : null,
			total: attempt?.total_max ?? null,
			durationMs: attempt?.submitted_at != null && attempt.started_at != null && attempt.submitted_at > attempt.started_at
				? attempt.submitted_at - attempt.started_at : null,
		};
	}).sort((a, b) => (b.score ?? -1) - (a.score ?? -1) || a.name.localeCompare(b.name));
	const toMark = pendingMark(data.unmarked[0], people);
	return c.json<QuizAdminDetail>({
		quiz: overview(quiz, data, names), people, toMark,
		questions: data.questions.map((question) => insight(question, data.submitted, data.byAttempt)),
	});
});

adminQuizRoutes.get("/:quizId/people/:personId", async (c) => {
	const { quizId, personId } = c.req.param();
	const data = await work(c.env, quizId);
	const attempt = data.attempts.find((row) => row.user_id === personId);
	if (!attempt) return c.json({ error: "This person has not started the quiz." }, 404);
	const answers = data.byAttempt.get(attempt.id);
	return c.json({ questions: data.questions.map((q) => reviewQuestion(q, answers?.get(q.id))) });
});

const quizAction = z.object({ action: z.enum(["open", "close", "release"]) });
adminQuizRoutes.post("/:quizId/status", async (c) => {
	const quiz = await getQuizById(c.env, c.req.param("quizId"));
	if (!quiz) return c.json({ error: "Quiz could not be found." }, 404);
	const input = quizAction.safeParse(await c.req.json().catch(() => null));
	if (!input.success) return c.json({ error: "Choose an action for this quiz." }, 400);
	const { action } = input.data;
	if (quiz.results_released_at && action === "release") return c.json({ saved: true });
	const expected = { open: "draft", close: "open", release: "closed" } as const;
	if (quiz.status !== expected[action] || quiz.results_released_at) return c.json({ error: "This quiz has changed. Refresh and try again." }, 409);
	if (action === "release") {
		const data = await work(c.env, quiz.id);
		if (data.unmarked.length || data.submitted.some((attempt) => attempt.status !== "graded")) {
			return c.json({ error: "Mark the remaining short answers before releasing results." }, 409);
		}
	}
	const status = action === "open" ? "open" : "closed";
	const released = action === "release" ? Date.now() : null;
	const written = await writeQuiz(c.env, quiz, [
		c.env.DB.prepare("UPDATE quizzes SET status = ?, results_released_at = ? WHERE id = ?").bind(status, released, quiz.id),
	]);
	const confirmed = written && await getQuizById(c.env, quiz.id);
	if (!confirmed || confirmed.status !== status || confirmed.results_released_at !== released) {
		return c.json({ error: "This quiz has changed. Refresh and try again." }, 409);
	}
	return c.json({ saved: true });
});

const markBody = z.object({ questionId: z.string(), personId: z.string(), points: z.number().finite(), note: z.string().max(20_000) });
adminQuizRoutes.post("/:quizId/mark", async (c) => {
	const quiz = await getQuizById(c.env, c.req.param("quizId"));
	if (!quiz) return c.json({ error: "Quiz could not be found." }, 404);
	const input = markBody.safeParse(await c.req.json().catch(() => null));
	if (!input.success) return c.json({ error: "Choose a score for this answer." }, 400);
	const { questionId, personId, points, note } = input.data;
	const result = await markShortAnswer(c.env, quiz, questionId, personId, points, note);
	if (result === "invalid") return c.json({ error: "Choose a score within the question's range." }, 400);
	if (result !== "saved") return c.json({ error: "This answer has changed. Refresh and try again." }, 409);
	return c.json({ saved: true });
});

adminQuizRoutes.post("/:quizId/questions/:questionId/accept", async (c) => {
	const { quizId, questionId } = c.req.param();
	const quiz = await getQuizById(c.env, quizId);
	if (!quiz) return c.json({ error: "Quiz could not be found." }, 404);
	if (quiz.results_released_at) return c.json({ error: "Results have already been released." }, 409);
	const input = z.object({ optionId: z.string(), attemptCount: z.number().int().nonnegative() }).safeParse(await c.req.json().catch(() => null));
	const data = await work(c.env, quizId);
	const question = data.questions.find((q) => q.id === questionId);
	if (!input.success || !question || question.type === "short" ||
		!publicQuestion(question).options.some((option) => option.id === input.data.optionId)) {
		return c.json({ error: "Choose an option from this question." }, 400);
	}
	const { optionId, attemptCount } = input.data;
	const accepted = jsonIds(question.also_accept_json);
	if (accepted.includes(optionId) || parseCorrect(question).includes(optionId)) return c.json({ saved: true });
	const affected = data.submitted.filter((attempt) => {
		const answer = data.byAttempt.get(attempt.id)?.get(question.id);
		return answer && parseSelected(answer).includes(optionId);
	});
	if (affected.length !== attemptCount) {
		return c.json({ error: "The number of attempts changed. Close this confirmation and choose the option again." }, 409);
	}
	const amended = { ...question, also_accept_json: JSON.stringify([...accepted, optionId]) };
	const statements = [c.env.DB.prepare("UPDATE quiz_questions SET also_accept_json = ?, updated_at = ? WHERE id = ?")
		.bind(amended.also_accept_json, Date.now(), question.id)];
	for (const attempt of affected) {
		const answers = data.byAttempt.get(attempt.id);
		const answer = answers?.get(question.id);
		if (!answer) continue;
		const grade = markChoice(amended, parseSelected(answer));
		const award = Math.max(grade.awarded, answer.awarded_points ?? 0);
		const awards = Object.fromEntries([...answers?.values() ?? []].map((row) => [row.question_id, row.awarded_points]));
		awards[question.id] = award;
		statements.push(c.env.DB.prepare("UPDATE quiz_answers SET awarded_points = ?, is_correct = ?, updated_at = ? WHERE id = ?")
			.bind(award, Number(grade.isCorrect), Date.now(), answer.id), scoreUpdate(c.env, attempt, data.questions, awards));
	}
	const written = await writeQuiz(c.env, quiz, statements);
	const confirmed = written && (await listQuestions(c.env, quizId)).find((q) => q.id === questionId);
	if (!confirmed || !jsonIds(confirmed.also_accept_json).includes(optionId)) {
		return c.json({ error: "This quiz has changed. Refresh and try again." }, 409);
	}
	return c.json({ saved: true });
});
