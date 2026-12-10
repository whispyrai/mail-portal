import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { Env } from "../../types.ts";
import { sqliteD1 } from "./sqlite-d1.mjs";
import { conversationBrief, classifyPeopleConversation, translateMessage } from "./conversation.ts";
import { makeDraft, similarSentWriting, UnsupportedDraft } from "./drafts.ts";
import { learnVoice, readOwnSentWriting, writeVoiceCard, writeBriefCorrection } from "./writing.ts";
import { COMPANY_NOTES } from "../prompts.ts";
import { pricedNeurons, readAiUsage, recordVectorize } from "./projection.ts";
import { DRAFT_CANDIDATES, neuronCount, neuronMicros } from "./model-rates.ts";
import { arabicGreeting, normalizeArabicGreeting } from "./draft-language.ts";
import { actorUserId, claimCheck, draftInput, fixture, mailboxId, reply, thread } from "./writing-fixture.test.ts";

test("an Arabic shared draft leaves the closing and company name out", async () => {
	const f = fixture([reply("أهلاً يا محمود،\n\nشكرًا على رسالتك بخصوص الطلب.\n\nمع أطيب التحيات،\nWiserChat")]);
	const result = await makeDraft(f.env, { ...draftInput, shared: true, signature: "",
		thread: [{ ...thread[0]!, senderName: "محمود", body: "بعتلكم تفاصيل الطلب." }] });
	assert.equal(result.text, "أهلاً يا محمود،\n\nشكرًا على رسالتك بخصوص الطلب.");
});

test("Arabic list markers do not invent facts and an Arabic name in English does not change translation direction", async () => {
	const text = "١. هل يناسبك الاجتماع؟\n۲. هل تفضل مكالمة؟";
	const f = fixture([reply(text), "ترجمة"]);
	assert.equal((await makeDraft(f.env, { ...draftInput, thread: [{ ...thread[0]!, body: "هل تناسبك مكالمة مع الفريق بخصوص المشروع؟" }] })).text, text);
	assert.equal((await translateMessage(f.env, mailboxId, { ...thread[0]!, body: "Hi أحمد, can we please talk next week?" })).language, "ar");
});

test("Arabic drafts retry if the claim check leaves only a greeting", async () => {
	const f = fixture([
		reply("صباح النور يا أستاذ محمود،\n\nهنكون على تواصل قريب."),
		reply("صباح النور يا أستاذ محمود،\n\nقصدك شرق التسعين ولا غربه؟"),
	], [{ unsupported: [{ sentence: "هنكون على تواصل قريب.", rewrite: "" }] }]);
	const answer = await makeDraft(f.env, { ...draftInput, signature: "", shared: true, company: COMPANY_NOTES.wiser,
		thread: [{ ...thread[0]!, body: "محتاج شقة في التجمع قريبة من شارع التسعين." }],
	});
	assert.match(answer.text, /شرق التسعين ولا غربه/);
	assert.doesNotMatch(answer.text, /هنكون على تواصل/);
});

test("an Arabic reply does not echo the recipient and keeps their name as written", async () => {
	const incoming = "أهلاً زياد، عندي اقتراح صغير للمشروع الجديد. عندكم وقت نتكلم عن تفاصيله؟";
	const f = fixture([
		reply(incoming),
		reply("أهلاً Salma،\n\nممكن نتكلم عن تفاصيل المشروع. إيه الوقت اللي يناسبك؟"),
	]);
	const result = await makeDraft(f.env, { ...draftInput, thread: [{ ...thread[0]!, senderName: "Salma", body: incoming }] });
	assert.equal(result.text, "أهلاً يا Salma،\n\nممكن نتكلم عن تفاصيل المشروع. إيه الوقت اللي يناسبك؟");
	assert.equal(f.calls(), 2);
});

test("Arabic drafting keeps the concrete question as evidence and leaves the answer to the checked model", async () => {
	const f = fixture([reply("أهلاً،\n\nخلينا نشوف في الديمو إزاي الليدز بتتوزع بين رقمي الواتساب. إيه الوقت اللي يناسبك؟")]);
	const question = "عندنا رقمين واتساب. ممكن أشوف إزاي الليد بيتوزع بينهم في الديمو؟";
	const result = await makeDraft(f.env, { ...draftInput, thread: [{ ...thread[0]!, senderName: "Salma", body: question }] });
	assert.match(result.text, /في الديمو.*رقمي الواتساب/);
	assert.match(JSON.stringify(f.prompts[0]), /عندنا رقمين واتساب/);
	assert.equal(f.calls(), 1);
});

test("an unanswered Arabic inquiry gets a nudge on draft and regenerate", async () => {
	const f = fixture([
		reply("أهلاً يا أحمد،\n\nلسه بتدور على شقة قريبة من المدرسة؟"),
		reply("أهلاً يا أحمد،\n\nحبيت أتابع معاك لو موضوع الشقة لسه مطروح."),
	]);
	const input = { ...draftInput, shared: true, thread: [
		{ ...thread[0]!, senderName: "أحمد", body: "محتاج شقة قريبة من المدرسة." },
		{ id: "sent", sender: mailboxId, body: "إيه الميزانية اللي تناسبك؟", subject: "شقة", folderId: "sent", recipient: "prospect@example.com" },
	] };
	const first = await makeDraft(f.env, input);
	const next = await makeDraft(f.env, { ...input, request: { ...input.request, regeneration: { id: crypto.randomUUID(), previous: first.text } } });
	assert.match(first.text, /^أهلاً يا أحمد،/u);
	assert.doesNotMatch(first.text + next.text, /الميزانية/u);
	assert.notEqual(next.text, first.text);
});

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

test("an Arabic reply keeps the named parallel channels and leaves the closing to compose", async () => {
	const f = fixture([
		reply("أهلاً يا كريم،\n\nتحب الديمو إمتى؟"),
		reply("أهلاً يا كريم،\n\nممكن نشوف في الديمو إزاي الطلبات بتتوزع بين الفريقين، وكل فريق بيستخدم حساب إنستجرام مختلف. إمتى يناسبك الديمو؟\n\nمع تحياتي،\nكريم"),
	]);
	const draft = await makeDraft(f.env, { ...draftInput, thread: [{
		...thread[0]!, senderName: "كريم", body: "عندنا فريقين وكل واحد بيشتغل من حساب إنستجرام مختلف. ينفع أشوف إزاي الطلبات بتتوزع بينهم في الديمو؟",
	}] });
	assert.match(draft.text, /الطلبات بتتوزع بين الفريقين.*حساب إنستجرام مختلف/);
	assert.doesNotMatch(draft.text, /مع تحياتي/);
	assert.equal(f.calls(), 2);
});

test("a held Arabic routing reply can offer the specific agenda already on the table", async () => {
	const f = fixture([reply("أهلاً يا كريم،\n\nممكن تقولي إمتى يناسبك الديمو؟")]);
	const draft = await makeDraft(f.env, { ...draftInput, thread: [
		{ id: "sent", sender: mailboxId, folderId: "sent", subject: "Demo", body: "Would a demo help?" },
		{ ...thread[0]!, senderName: "كريم", body: "عندنا فريقين وكل واحد بيشتغل من حساب إنستجرام مختلف. ينفع أشوف إزاي الطلبات بتتوزع بينهم في الديمو؟" },
	] });
	assert.match(draft.text, /طريقة توزيع الطلبات.*حساب إنستجرام مختلف/);
	assert.doesNotMatch(draft.text, /النظام بيوزع/);
});
