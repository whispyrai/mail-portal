import assert from "node:assert/strict";
import test from "node:test";
import {
  getSendLaterPresets,
  validateScheduledDate,
} from "./send-later.ts";

test("presets use local calendar dates and omit an elapsed later-today slot", () => {
  const fridayMorning = new Date(2026, 6, 10, 10, 15);
  const presets = getSendLaterPresets(fridayMorning);

  assert.deepEqual(
    presets.map((preset) => preset.id),
    ["later-today", "tomorrow-morning", "next-monday-morning"],
  );
  assert.deepEqual(
    presets.map(({ date }) => [
      date.getFullYear(),
      date.getMonth(),
      date.getDate(),
      date.getHours(),
      date.getMinutes(),
    ]),
    [
      [2026, 6, 10, 17, 0],
      [2026, 6, 11, 9, 0],
      [2026, 6, 13, 9, 0],
    ],
  );

  const fridayEvening = new Date(2026, 6, 10, 18, 0);
  assert.deepEqual(
    getSendLaterPresets(fridayEvening).map((preset) => preset.id),
    ["tomorrow-morning", "next-monday-morning"],
  );
});

test("a picked send time must be a minute to a year ahead", () => {
  const now = new Date(2026, 0, 15, 12, 0);
  const picked = new Date(2026, 0, 16, 9, 30);
  assert.deepEqual(validateScheduledDate(picked, now), { ok: true, date: picked });
  assert.deepEqual(validateScheduledDate(new Date(Number.NaN), now), {
    ok: false,
    error: "Choose a valid local date and time.",
  });
  assert.deepEqual(validateScheduledDate(new Date(2026, 0, 15, 12, 0, 30), now), {
    ok: false,
    error: "Choose a time at least one minute in the future.",
  });
  assert.deepEqual(validateScheduledDate(new Date(2027, 0, 16, 12, 0), now), {
    ok: false,
    error: "Choose a time within the next year.",
  });
});

test("a previously selected preset is revalidated at submission time", () => {
  const selected = new Date(2026, 0, 15, 17, 0);
	assert.deepEqual(
		validateScheduledDate(selected, new Date(2026, 0, 15, 17, 1)),
		{
			ok: false,
			error: "Choose a time at least one minute in the future.",
		},
	);
});
