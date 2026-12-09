import { test } from "node:test";
import assert from "node:assert/strict";
import { writingVoiceSample } from "./writing-voice-sample.ts";

test("the sample uses one greeting rather than reciting the voice card", () => {
	assert.deepEqual(writingVoiceSample({ greeting: "Hi, Dear, Hey, Hi there", language: "English" }), [
		"Hi Alex,", "Thanks for sending the details. Would tomorrow morning work for a quick call?",
	]);
	assert.equal(writingVoiceSample({ greeting: "Usually no greeting", language: "English" }).length, 1);
	assert.equal(writingVoiceSample({ greeting: "أهلاً، مرحباً", language: "Arabic" })[0], "أهلاً،");
});
