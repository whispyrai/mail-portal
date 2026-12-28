import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import test from "node:test";
import { Hono } from "hono";
import { adminQuizRoutes } from "./admin-routes.ts";
import { quizRoutes, type QuizEnv } from "./rep-routes.ts";
import type { Env } from "../types.ts";

async function fixture() {
	const db = new DatabaseSync(":memory:");
	for (const migration of ["0001_create_users", "0002_create_quizzes", "0027_quiz_result_release"]) {
		db.exec(await readFile(new URL(`../../migrations/${migration}.sql`, import.meta.url), "utf8"));
	}
	db.exec(`
		INSERT INTO users (id, email, password_hash, password_salt, role, is_active, mailbox_address, created_at, updated_at)
		VALUES ('rep', 'rep@example.invalid', 'x', 'x', 'AGENT', 1, 'rep@example.invalid', 1, 1),
			('peer', 'peer@example.invalid', 'x', 'x', 'AGENT', 1, 'peer@example.invalid', 1, 1),
			('legacy', 'legacy@example.invalid', 'x', 'x', 'AGENT', 1, 'legacy@example.invalid', 1, 1);
		INSERT INTO quizzes (id, key, title_en, title_ar, status, created_at, updated_at)
		VALUES ('sample', 'sample', 'Week One', 'الأسبوع الأول', 'open', 1, 1);
		INSERT INTO quiz_questions (id, quiz_id, position, type, points, prompt_en, prompt_ar, options_json,
			correct_json, explanation_en, rubric_en, created_at, updated_at)
		VALUES ('mcq', 'sample', 1, 'multi', 1, 'Pick two', 'اختار اتنين',
			'[{"id":"a","en":"Alpha","ar":"ألف"},{"id":"b","en":"Beta","ar":"باء"},{"id":"c","en":"Gamma","ar":"جيم"}]',
			'["a","b"]', 'private explanation', '', 1, 1),
			('short', 'sample', 2, 'short', 2, 'Why?', 'ليه؟', NULL, NULL, '', 'private rubric', 1, 1);
	`);
	class Statement {
		values: SQLInputValue[] = [];
		readonly sql: string;
		constructor(sql: string) { this.sql = sql; }
		bind(...args: SQLInputValue[]) { this.values = args; return this; }
		async all() { return { results: db.prepare(this.sql).all(...this.values) }; }
		async raw() {
			const statement = db.prepare(this.sql);
			statement.setReturnArrays(true);
			return statement.all(...this.values);
		}
		run() { return { success: true, meta: { changes: Number(db.prepare(this.sql).run(...this.values).changes) } }; }
	}
	const env = {
		BRAND: "whispyr", FEATURES: ["quiz"],
		BUCKET: { get: async (key: string) => key === "mailboxes/rep@example.invalid.json" ? { json: async () => ({ fromName: "ريم محمود" }) } : null },
		DB: {
			prepare: (sql: string) => new Statement(sql),
			async batch(statements: Statement[]) {
				db.exec("BEGIN");
				try {
					const result = statements.map((statement) => statement.run());
					db.exec("COMMIT");
					return result;
				} catch (error) {
					db.exec("ROLLBACK");
					throw error;
				}
			},
		},
	} as unknown as Env;
	const app = new Hono<QuizEnv>();
	app.use("*", async (c, next) => {
		const sub = c.req.header("test-person");
		if (sub) c.set("session", { sub, email: `${sub}@example.invalid`, mailbox: `${sub}@example.invalid`, role: sub === "admin" ? "ADMIN" : "AGENT" });
		await next();
	});
	app.route("/api/v1/quizzes", quizRoutes);
	app.route("/api/v1/admin/quizzes", adminQuizRoutes);
	const call = (path: string, person: string, method = "GET", body?: unknown, overrides?: Partial<Env>) =>
		app.request(`/api/v1/${path}`, { method, headers: { "test-person": person, "content-type": "application/json" }, body: JSON.stringify(body) }, { ...env, ...overrides });
	return { db, call };
}

test("rep, signed-out and non-Whispyr requests cannot access admin quiz data or mutations", async () => {
	const { call } = await fixture();
	assert.equal((await call("quizzes", "")).status, 401);
	assert.equal((await call("quizzes", "admin")).status, 403);
	assert.equal((await call("quizzes/sample/start", "admin", "POST")).status, 403);
	for (const [path, method, body] of [
		["admin/quizzes", "GET"],
		["admin/quizzes/sample", "GET"],
		["admin/quizzes/sample/people/peer", "GET"],
		["admin/quizzes/sample/status", "POST", { action: "close" }],
		["admin/quizzes/sample/mark", "POST", {}],
		["admin/quizzes/sample/questions/mcq/accept", "POST", {}],
	] as const) {
		assert.equal((await call(path, "rep", method, body)).status, 403, path);
		for (const BRAND of ["wiser", "marquista", "1997visuals", "byoutak"] as const) {
			assert.equal((await call(path, "admin", method, body, { BRAND })).status, 404, path);
			assert.equal((await call("quizzes", "rep", "GET", undefined, { BRAND })).status, 404);
		}
	}
	assert.equal((await call("quizzes", "rep", "GET", undefined, { FEATURES: [] })).status, 404);
});

test("persistent drafts use one attempt and reveal no key, rubric or score until admin release", async () => {
	const { db, call } = await fixture();
	const start = () => call("quizzes/sample/start", "rep", "POST");
	for (const result of await Promise.all([start(), start()])) assert.equal(result.status, 200);
	const first = db.prepare("SELECT started_at FROM quiz_attempts").get()?.started_at;
	assert.equal((await call("quizzes/sample", "rep")).status, 200);
	const taking = await (await call("quizzes/sample", "rep")).text();
	assert.doesNotMatch(taking, /correct|explanation|rubric|private|score/);
	assert.match(taking, /Pick two/);
	assert.equal((await call("quizzes/sample/answers/mcq", "rep", "PUT", { selected: ["a"], text: "" })).status, 200);
	assert.equal((await call("quizzes/sample/answers/short", "rep", "PUT", { selected: [], text: "إجابة" })).status, 200);
	const resumed = await (await call("quizzes/sample", "rep")).json();
	assert.deepEqual(resumed.answers, { mcq: { selected: ["a"], text: "" }, short: { selected: [], text: "إجابة" } });
	const submit = () => call("quizzes/sample/submit", "rep", "POST");
	for (const result of await Promise.all([submit(), submit()])) assert.equal(result.status, 200);
	assert.equal((await call("quizzes/sample/answers/mcq", "rep", "PUT", { selected: ["a", "b"], text: "" })).status, 409);
	assert.equal(db.prepare("SELECT COUNT(*) AS count FROM quiz_attempts").get()?.count, 1);
	assert.equal(db.prepare("SELECT started_at FROM quiz_attempts").get()?.started_at, first);
	assert.equal(db.prepare("SELECT mcq_score FROM quiz_attempts").get()?.mcq_score, 0.5);

	const pending = await (await call("quizzes/sample", "rep")).text();
	assert.match(pending, /"state":"submitted"/);
	assert.doesNotMatch(pending, /correct|explanation|rubric|private|score|إجابة/);
	const detail = await (await call("admin/quizzes/sample", "admin")).json();
	assert.equal(detail.quiz.submitted, 1);
	assert.ok(detail.quiz.eligible.some((person) => person.name === "ريم محمود"));
	assert.equal(detail.toMark.firstName, "ريم");
	assert.equal(detail.questions[0].picks.a, 1);
	const mark = { questionId: "short", personId: "rep", points: 1.5, note: "Clear example" };
	assert.equal((await call("admin/quizzes/sample/mark", "admin", "POST", mark)).status, 200);
	assert.equal(db.prepare("SELECT status FROM quiz_attempts").get()?.status, "graded");
	assert.equal((await call("admin/quizzes/sample/questions/mcq/accept", "admin", "POST", { optionId: "c", attemptCount: 0 })).status, 200);
	assert.doesNotMatch(await (await call("quizzes/sample", "rep")).text(), /correct|explanation|rubric|private|score/);
	assert.equal((await call("admin/quizzes/sample/status", "admin", "POST", { action: "release" })).status, 409);
	assert.equal((await call("admin/quizzes/sample/status", "admin", "POST", { action: "close" })).status, 200);
	assert.equal((await call("admin/quizzes/sample/status", "admin", "POST", { action: "release" })).status, 200);
	const released = await (await call("quizzes/sample", "rep")).json();
	assert.equal(released.state, "released");
	assert.equal(released.score, 2);
	assert.equal(released.total, 3);
	assert.equal(released.questions[0].explanation.en, "private explanation");
	assert.equal(released.questions[1].note, "Clear example");
	assert.equal((await call("quizzes/sample", "peer")).status, 404);
	assert.doesNotMatch(await (await call("quizzes/sample", "rep")).text(), /rubric/);
});

test("seeding is idempotent and existing production-shaped submissions enter the marking queue", async () => {
	const { db, call } = await fixture();
	db.exec(`
		INSERT INTO quiz_attempts (id, quiz_id, user_id, status, started_at, submitted_at, mcq_score, mcq_max, short_max, total_max, created_at, updated_at)
		VALUES ('legacy-attempt', 'sample', 'legacy', 'submitted', 10, 10, 0.5, 1, 2, 3, 10, 10);
		INSERT INTO quiz_answers (id, attempt_id, question_id, selected_json, awarded_points, is_correct, created_at, updated_at)
		VALUES ('legacy-answer', 'legacy-attempt', 'mcq', '["a","b","c"]', 0.5, 0, 10, 10);
	`);
	for (const result of await Promise.all([call("admin/quizzes", "admin"), call("admin/quizzes", "admin")])) {
		assert.equal(result.status, 200);
		assert.equal((await result.json()).quizzes.length, 4);
	}
	assert.equal(db.prepare("SELECT COUNT(*) AS count FROM quizzes WHERE status = 'draft'").get()?.count, 3);
	const detail = await (await call("admin/quizzes/sample", "admin")).json();
	assert.equal(detail.toMark.personId, "legacy");
	assert.equal(detail.people.find((person) => person.id === "legacy").durationMs, null);
	assert.equal((await call("admin/quizzes/sample/status", "admin", "POST", { action: "close" })).status, 200);
	assert.equal((await call("admin/quizzes/sample/status", "admin", "POST", { action: "release" })).status, 409);
	assert.equal((await call("admin/quizzes/sample/questions/mcq/accept", "admin", "POST", { optionId: "c", attemptCount: 1 })).status, 200);
	assert.equal((await call("admin/quizzes/sample/mark", "admin", "POST", { questionId: "short", personId: "legacy", points: 0, note: "" })).status, 200);
	assert.equal(db.prepare("SELECT total_score FROM quiz_attempts").get()?.total_score, 1);
	assert.equal((await call("admin/quizzes/sample/status", "admin", "POST", { action: "release" })).status, 200);
});

test("eligible counts exclude inactive teammates and admins while preserving their submitted history", async () => {
	const { db, call } = await fixture();
	db.exec(`
		UPDATE users SET is_active = 0 WHERE id = 'legacy';
		UPDATE users SET role = 'ADMIN' WHERE id = 'peer';
		INSERT INTO quiz_attempts (id, quiz_id, user_id, status, submitted_at, created_at, updated_at)
		VALUES ('legacy-attempt', 'sample', 'legacy', 'submitted', 10, 10, 10),
			('admin-attempt', 'sample', 'peer', 'submitted', 10, 10, 10);
	`);
	const detail = await (await call("admin/quizzes/sample", "admin")).json();
	assert.deepEqual(detail.quiz.eligible, [{ name: "ريم محمود", email: "rep@example.invalid" }]);
	assert.equal(detail.quiz.submitted, 0);
	assert.equal(detail.people.length, 3);
	assert.equal(detail.people.find((person) => person.id === "legacy").status, "submitted");
	assert.equal(detail.people.find((person) => person.id === "legacy").name, "legacy@example.invalid");
	assert.equal((await call("admin/quizzes/sample/questions/mcq/accept", "admin", "POST", { optionId: "c", attemptCount: 1 })).status, 409);
});
