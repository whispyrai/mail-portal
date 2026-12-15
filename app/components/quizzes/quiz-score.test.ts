import assert from "node:assert/strict";
import test from "node:test";
import { scorePoints, scoreSummary } from "./quiz-score.ts";

test("quiz totals use one decimal, percentage uses the stored score, and chips omit unnecessary zeroes", () => {
	assert.equal(scoreSummary(17.41, 40), "17.4 / 40 · 44%");
	assert.equal(scoreSummary(0.49, 1), "0.5 / 1 · 49%");
	assert.equal(scoreSummary(0, 40), "0.0 / 40 · 0%");
	assert.equal(scorePoints(1), "1");
	assert.equal(scorePoints(0.333), "0.3");
	assert.equal(scorePoints(0.5), "0.5");
});
