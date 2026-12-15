import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { AiUsageReservation } from "./ai-cost-control.ts";
import { D1AiCostControlStore } from "./ai-cost-control-d1.ts";

import { sqliteD1 } from "../testing/sqlite-d1.mjs";

const MONTH_KEY = "2026-07";
const APPROVED_BUDGET_MICROS = 1_000_000;

function reservation(
	id: string,
	estimatedCostMicros: number,
	createdAt: number,
): AiUsageReservation {
	return {
		id,
		environment: "test",
		monthKey: MONTH_KEY,
		feature: "today-brief",
		actorUserId: "usr_owner",
		mailboxId: "owner@wiserchat.ai",
		requestedTier: "auto",
		selectedTier: "cheap",
		model: "test-model",
		state: "reserved",
		estimatedCostMicros,
		expiresAt: createdAt + 60_000,
		createdAt,
	};
}

test("D1 AI cost control reserves, completes, fails, and raises the cap with aggregate triggers live", async () => {
	const database = new DatabaseSync(":memory:");
	database.exec("PRAGMA foreign_keys = ON");
	database.exec(
		readFileSync(
			new URL("../../migrations/0004_create_ai_cost_controls.sql", import.meta.url),
			"utf8",
		),
	);
	const store = new D1AiCostControlStore(sqliteD1(database), APPROVED_BUDGET_MICROS);

	const first = await store.tryReserve(
		reservation("evt_first", 400_000, 100),
		APPROVED_BUDGET_MICROS,
		APPROVED_BUDGET_MICROS,
	);
	assert.equal(first.reserved, true);
	assert.equal(first.month.reservedMicros, 400_000);

	const overBudget = await store.tryReserve(
		reservation("evt_over_budget", 700_000, 200),
		APPROVED_BUDGET_MICROS,
		APPROVED_BUDGET_MICROS,
	);
	assert.equal(overBudget.reserved, false);
	assert.equal(overBudget.month.reservedMicros, 400_000);

	const completed = await store.completeReservation(
		"evt_first",
		{ actualCostMicros: 300_000, promptTokens: 10, completionTokens: 20 },
		250_000,
		300,
	);
	assert.equal(completed.completed, true);
	assert.equal(completed.emitAlert, true);
	assert.equal(completed.month.spentMicros, 300_000);
	assert.equal(completed.month.reservedMicros, 0);

	assert.equal(
		(await store.completeReservation(
			"evt_first",
			{ actualCostMicros: 1, promptTokens: 0, completionTokens: 0 },
			250_000,
			400,
		)).completed,
		false,
	);

	const failing = await store.tryReserve(
		reservation("evt_failing", 200_000, 500),
		APPROVED_BUDGET_MICROS,
		APPROVED_BUDGET_MICROS,
	);
	assert.equal(failing.reserved, true);
	assert.equal(await store.markReservationStarted("evt_failing", 600), true);
	assert.equal(
		await store.failReservation("evt_failing", {
			errorCode: "provider_timeout",
			failedAt: 700,
			charge: "auto",
		}),
		true,
	);
	const afterFailure = await store.getMonth("test", MONTH_KEY);
	assert.equal(afterFailure?.reservedMicros, 0);
	assert.equal(afterFailure?.spentMicros, 500_000);

	const raised = await store.approveBudget({
		environment: "test",
		monthKey: MONTH_KEY,
		newApprovedBudgetMicros: 2_000_000,
		reviewedBy: "usr_admin",
		reason: "launch week",
		reviewedAt: 800,
		reviewId: "rev_first",
	});
	assert.equal(raised.approvedBudgetMicros, 2_000_000);

	await assert.rejects(
		store.approveBudget({
			environment: "test",
			monthKey: MONTH_KEY,
			newApprovedBudgetMicros: 1_500_000,
			reviewedBy: "usr_admin",
			reason: "lowering is not an approval",
			reviewedAt: 900,
			reviewId: "rev_second",
		}),
		/did not raise the active monthly cap/,
	);
});

test("neuron budget credits only that UTC day's usage and reserves atomically against the monthly cap", async () => {
	const database = new DatabaseSync(":memory:");
	database.exec(readFileSync(new URL("../../migrations/0004_create_ai_cost_controls.sql", import.meta.url), "utf8"));
	const store = new D1AiCostControlStore(sqliteD1(database), 100, 50);
	const reserve = (id: string, cost: number, time: string) => store.tryReserve({
		...reservation(id, cost, Date.parse(time)),
		model: "@cf/meta/llama-4-scout-17b-16e-instruct",
	}, 100, 100);
	assert.equal((await reserve("one", 90, "2026-07-01T22:00Z")).reserved, true);
	assert.equal((await reserve("two", 90, "2026-07-02T00:01Z")).reserved, true);
	const concurrent = await Promise.all([
		reserve("three", 20, "2026-07-02T00:02Z"),
		reserve("four", 20, "2026-07-02T00:02Z"),
	]);
	assert.equal(concurrent.filter((a) => a.reserved).length, 1);
	assert.equal((await reserve("five", 50, "2026-07-03T00:00Z")).reserved, true);
	assert.equal((await reserve("six", 1, "2026-07-03T00:01Z")).reserved, false);
	database.close();
});

test("daily free credit preserves the strong-tier alert cap and admin-approved cheap headroom", async () => {
	const { AiCostController } = await import("./ai-cost-control.ts");
	const { SCOUT, LLAMA } = await import("./ai/model-rates.ts");
	const database = new DatabaseSync(":memory:");
	database.exec(readFileSync(new URL("../../migrations/0004_create_ai_cost_controls.sql", import.meta.url), "utf8"));
	const now = Date.parse("2026-07-01T22:00Z");
	const config = { environment: "test", cheapModel: SCOUT, strongModel: LLAMA,
		reviewThresholdMicros: 150, alertThresholdMicros: 100, dailyFreeMicros: 50 };
	const cost = new AiCostController(new D1AiCostControlStore(sqliteD1(database), 150, 50), config, { now: () => now });
	const usage = { feature: "writing_draft", escalationReason: "Selected for personal draft quality" };
	const strong = await cost.beginUsage({ ...usage, requestedTier: "strong", estimatedCostMicros: 151 });
	assert.equal(strong.reason, "strong_tier_paused_at_alert_threshold");
	assert.equal((await cost.beginUsage({ ...usage, requestedTier: "cheap", estimatedCostMicros: 220 })).reason, "admin_review_required");
	await cost.approveMonthlyBudget({ newApprovedBudgetMicros: 200, reviewedBy: "admin", reason: "Approved" });
	assert.equal((await cost.beginUsage({ ...usage, requestedTier: "cheap", estimatedCostMicros: 220 })).decision, "allow");
	database.close();
});
