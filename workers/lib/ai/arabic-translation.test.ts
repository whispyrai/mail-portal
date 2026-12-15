import { test } from "node:test";
import assert from "node:assert/strict";
import { translateMessage } from "./conversation.ts";
import { fixture, mailboxId, thread } from "./writing-fixture.test.ts";

test("a translation never says an Egyptian Arabic promise to send already happened", async () => {
	const f = fixture(["All done. I have sent the offer file after Management reviewed item four."]);
	const result = await translateMessage(f.env, mailboxId, { ...thread[0]!, body: "تمام. هبعت ملف العرض بعد ما الإدارة تراجع البند الرابع." });
	assert.match(result.text, /I will send the offer file/);
});

test("translation preserves exact durations separately from ordinals", async () => {
	const f = fixture(["Remove ⟦DURATION1⟧ from the start of the clip, then wait ⟦DURATION2⟧."]);
	const result = await translateMessage(f.env, mailboxId, { ...thread[0]!,
		body: "شيل الثانيتين من أول المقطع وبعدين استنى ٣ دقائق." });
	assert.equal(result.text, "Remove the two seconds from the start of the clip, then wait 3 minutes.");
});

