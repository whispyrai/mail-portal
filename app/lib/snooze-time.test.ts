import assert from "node:assert/strict";
import test from "node:test";
import {
	SnoozeTimeError,
	boundedSnoozeTime,
	snoozePresetTime,
} from "./snooze-time.ts";

test("snooze presets produce future local times with stable business-hour semantics", () => {
	const morning = new Date(2026, 6, 11, 10, 0, 0, 0);
	const laterToday = snoozePresetTime("later_today", morning);
	assert.equal(laterToday.getHours(), 18);
	assert.equal(laterToday.getDate(), 11);

	const evening = new Date(2026, 6, 11, 19, 0, 0, 0);
	const safeTomorrow = snoozePresetTime("later_today", evening);
	assert.equal(safeTomorrow.getDate(), 12);
	assert.equal(safeTomorrow.getHours(), 8);

	const tomorrow = snoozePresetTime("tomorrow", morning);
	assert.equal(tomorrow.getDate(), 12);
	assert.equal(tomorrow.getHours(), 8);

	const monday = snoozePresetTime("next_week", morning);
	assert.equal(monday.getDay(), 1);
	assert.equal(monday.getHours(), 8);
});

test("a picked time is kept only from a minute ahead to a year ahead", () => {
	const now = new Date(2026, 6, 11, 10, 0, 0, 0);
	const picked = new Date(2026, 6, 11, 15, 30, 0, 0);
	assert.equal(boundedSnoozeTime(picked, now), picked);
	for (const date of [new Date(Number.NaN), new Date(2026, 6, 11, 10, 0, 30), new Date(2027, 6, 12, 10, 0)]) {
		assert.throws(() => boundedSnoozeTime(date, now), SnoozeTimeError);
	}
});
