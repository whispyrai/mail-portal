import assert from "node:assert/strict";
import { test } from "node:test";
import { isolateLtrRuns } from "./bidi.ts";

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
