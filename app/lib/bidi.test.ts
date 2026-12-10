import assert from "node:assert/strict";
import { test } from "node:test";
import { isolateLtrRuns, splitArabicRuns } from "./bidi.ts";

const isolated = (run: string) => `⁦${run}⁩`;

test("emails, phone numbers and figures keep their order inside Arabic text", () => {
	assert.equal(
		isolateLtrRuns("راسلني على sara@marquista.co أو +20 100 555 1234 قبل 15:30"),
		`راسلني على ${isolated("sara@marquista.co")} أو ${isolated("+20 100 555 1234")} قبل ${isolated("15:30")}`,
	);
});

test("plain words are left alone", () => {
	assert.equal(isolateLtrRuns("صباح الخير"), "صباح الخير");
});

test("a subject's Arabic runs come apart from its English words, with the spaces and figures between Arabic words kept", () => {
	assert.deepEqual(splitArabicRuns("متابعة عرض Whispyr"), ["", "متابعة عرض", " Whispyr"]);
	assert.deepEqual(splitArabicRuns("Offer عرض 2026 الجديد for Q1"), ["Offer ", "عرض 2026 الجديد", " for Q1"]);
});
