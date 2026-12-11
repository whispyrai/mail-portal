import { test } from "node:test";
import assert from "node:assert/strict";
import { translateMessage } from "./conversation.ts";
import { fixture, mailboxId, thread } from "./writing-fixture.test.ts";

test("a changed translation repairs Egyptian Arabic's future and the review it depends on", async () => {
	const f = fixture(["All done. I have sent the booking sheet after Finance reviewed line nine."]);
	const result = await translateMessage(f.env, mailboxId, { ...thread[0]!, body: "تمام. هبعت شيت الحجوزات بعد ما فاينانس تراجع السطر التاسع." });
	assert.match(result.text, /I will send the booking sheet after Finance reviews line nine/);
});

test("translation preserves exact durations separately from ordinals", async () => {
	const f = fixture(["Remove ⟦DURATION1⟧ after the second title, then wait ⟦DURATION2⟧."]);
	const result = await translateMessage(f.env, mailboxId, { ...thread[0]!,
		body: "شيل الثانيتين بعد التايتل التاني وبعدين استنى ٣ دقائق." });
	assert.equal(result.text, "Remove the two seconds after the second title, then wait 3 minutes.");
});

