import assert from "node:assert/strict";
import { test } from "node:test";
import { formatClock, formatRelative, fromWallTime, wallTime } from "./zoned-time.ts";

const CAIRO = "Africa/Cairo";

test("a Cairo wall time round-trips through its instant, in winter and in summer time", () => {
	const winter = { year: 2026, month: 12, day: 13, hour: 9, minute: 0 };
	assert.equal(fromWallTime(winter, CAIRO).toISOString(), "2026-12-13T07:00:00.000Z");
	assert.deepEqual(wallTime(fromWallTime(winter, CAIRO), CAIRO), winter);
	const summer = { year: 2026, month: 7, day: 5, hour: 9, minute: 30 };
	assert.equal(fromWallTime(summer, CAIRO).toISOString(), "2026-07-05T06:30:00.000Z");
});

test("the clock is 12-hour, with ص and م in Arabic", () => {
	assert.equal(formatClock(0, 5), "12:05 AM");
	assert.equal(formatClock(15, 0), "3:00 PM");
	assert.equal(formatClock(15, 0, true), "3:00 م");
});

test("relative time says how long ago or how soon", () => {
	const now = new Date("2026-12-08T10:00:00Z");
	assert.equal(formatRelative(new Date("2026-12-08T09:59:40Z"), now), "just now");
	assert.equal(formatRelative(new Date("2026-12-08T07:00:00Z"), now), "3 hours ago");
	assert.equal(formatRelative(new Date("2026-12-10T10:00:00Z"), now), "in 2 days");
});

test("past a day, relative time follows the Cairo calendar and never drifts within a day", () => {
	// Sent Dec 7 at 7 AM Cairo; read through Dec 8 it stays "yesterday", whatever the hour.
	const sent = new Date("2026-12-07T05:00:00Z");
	assert.equal(formatRelative(sent, new Date("2026-12-08T06:00:00Z"), CAIRO), "yesterday");
	assert.equal(formatRelative(sent, new Date("2026-12-08T21:30:00Z"), CAIRO), "yesterday");
	assert.equal(formatRelative(sent, new Date("2026-12-08T22:30:00Z"), CAIRO), "2 days ago");
	assert.equal(formatRelative(new Date("2026-11-20T10:00:00Z"), new Date("2026-12-08T10:00:00Z"), CAIRO), "3 weeks ago");
	// The same two moments a viewer in Dubai reads by their own midnight, two hours earlier.
	assert.equal(formatRelative(sent, new Date("2026-12-08T21:30:00Z"), "Asia/Dubai"), "2 days ago");
});
