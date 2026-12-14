import assert from "node:assert/strict";
import test from "node:test";
import { laterPresets } from "./later-time.ts";

const cairo = (iso: string) => new Date(`${iso}+02:00`);
const show = (now: Date, zone = "Africa/Cairo") => laterPresets(now, zone).map((preset) => [preset.label, preset.at.toISOString()]);

test("a Tuesday morning offers today at 6 PM, tomorrow, Sunday and next week at 9 AM Cairo time", () => {
	assert.deepEqual(show(cairo("2026-12-08T10:00:00")), [
		["Later today", cairo("2026-12-08T18:00:00").toISOString()],
		["Tomorrow", cairo("2026-12-09T09:00:00").toISOString()],
		["Sunday", cairo("2026-12-13T09:00:00").toISOString()],
		["Next week", cairo("2026-12-15T09:00:00").toISOString()],
	]);
});

test("presets under half an hour away are dropped, and a Sunday that is a week out is not offered twice", () => {
	const labels = laterPresets(cairo("2026-12-06T17:45:00"), "Africa/Cairo").map((preset) => preset.label);
	assert.deepEqual(labels, ["Tomorrow", "Sunday"]);
});

test("the presets follow the viewer's own clock: tomorrow at 9 AM in Dubai is two hours before Cairo's", () => {
	const [, tomorrow] = show(cairo("2026-12-08T10:00:00"), "Asia/Dubai");
	assert.deepEqual(tomorrow, ["Tomorrow", new Date("2026-12-09T09:00:00+04:00").toISOString()]);
});
