import { test } from "node:test";
import assert from "node:assert/strict";
import { makeDraft, UnsupportedDraft } from "./drafts.ts";
import { factTokens } from "./refine.ts";
import { draftInput, fixture } from "./writing-fixture.test.ts";

const original = "Thanks for getting in touch. Could we talk on Thursday about the 12 seats?";
const refine = (action: "shorter" | "warmer" | "more-formal" | "arabic" | "english", text = original) =>
	({ ...draftInput, thread: [], request: { kind: "refine" as const, action, text } });

test("a rewrite of the owner's words reads freely and keeps every fact", async () => {
	const f = fixture([{ text: "Thank you so much for reaching out! Could we talk on Thursday about the 12 seats?" }]);
	const result = await makeDraft(f.env, refine("warmer"));
	assert.equal(result.text, "Thank you so much for reaching out! Could we talk on Thursday about the 12 seats?");
	assert.deepEqual(result.ownerBlanks, []);
});

test("a translation keeps the facts across scripts and digits", async () => {
	const f = fixture([{ text: "شكراً على تواصلك. ممكن نتكلم يوم الخميس عن الـ ١٢ مستخدم؟" }]);
	assert.equal((await makeDraft(f.env, refine("arabic"))).language, "Arabic");
	assert.deepEqual(factTokens("يوم الخميس عن الـ ١٢ مستخدم"), factTokens("on Thursday about the 12 seats"));
	assert.deepEqual(factTokens("خصم ١٠٪"), factTokens("a 10 percent discount"));
});

test("a rewrite that adds a number, a day or a link is refused on both models", async () => {
	for (const added of ["Could we talk on Thursday about the 15 seats?", "Could we talk on Friday about the 12 seats?",
		"Could we talk on Thursday about the 12 seats? See www.example.com", "Could we talk tomorrow, Thursday, about the 12 seats?",
		"Could we talk on Thursday about 12% more seats?"]) {
		const f = fixture([{ text: added }, { text: added }]);
		await assert.rejects(makeDraft(f.env, refine("shorter")), UnsupportedDraft);
		assert.equal(f.calls(), 2);
	}
});

test("a rewrite in the wrong language is retried on the second model", async () => {
	const f = fixture([{ text: original }, { text: "شكراً. ممكن نتكلم الخميس عن ١٢ مستخدم؟" }]);
	assert.equal((await makeDraft(f.env, refine("arabic"))).text, "شكراً. ممكن نتكلم الخميس عن ١٢ مستخدم؟");
});
