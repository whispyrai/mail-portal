import assert from "node:assert/strict";
import { test } from "node:test";
import { renderBriefLines } from "./conversation.ts";
import { renderDraftLines } from "./draft-lines.ts";
import { buildEvidencePack, type Evidence } from "./evidence.ts";
import { makeDraft } from "./drafts.ts";
import { runAiFrame, streamedEntries } from "./frame.ts";
import { draftInput, fixture, thread } from "./writing-fixture.test.ts";

test("the draft and Brief reject mutations even when the cited message has all the words", () => {
	for (let index = 1; index <= 300; index++) {
		const amount = 100 + (index * 7919) % 5000;
		const date = 1 + (index * 17) % 28;
		const arabic = index % 2 === 0;
		const text = arabic ? `السعر ${amount} جنيه يوم ${date} مارس.` : `The price is ${amount} EGP on March ${date}.`;
		const options = { language: arabic ? "Arabic" as const : "English" as const, following: false };
		const evidence: Evidence[] = [
			{ id: "1", kind: "ask", status: "open", messageId: "mail", side: "us", text },
			{ id: "2", kind: "ask", status: "open", messageId: "mail", side: "us", text: arabic ? "لن نرسل أي شيء." : "We will not send anything." },
		];
		const evaluate = (text: string, cites: string[], passes: boolean) => {
			const modelLine = { kind: "claim", text, cites };
			const [draft] = renderDraftLines([modelLine], evidence, options);
			assert.equal(draft?.source, passes ? "evidence" : "owner");
			assert.equal(draft?.citations.length, passes ? 1 : 0);
			const brief = renderBriefLines([modelLine], evidence);
			assert.equal(brief.length, Number(passes));
			if (passes) {
				assert.ok(draft?.text.includes(text));
				assert.equal(brief[0]?.spans[0]?.text, text);
			}
		};
		evaluate(text, ["1"], true);
		evaluate(text.replace(String(amount), String(amount + 1)), ["1"], false);
		evaluate(text.replace(String(date) + (arabic ? " مارس" : "."), String(date + 1) + (arabic ? " مارس" : ".")), ["1"], false);
		evaluate(text, ["2"], false);
		evaluate(text, ["1", "unknown"], false);
		evaluate(text, [], false);
		evaluate(arabic ? "نرسل أي شيء." : "We will send anything.", ["2"], false);
		evaluate(`${text} ${evidence[1]!.text}`, ["1", "2"], false);
	}
});

test("voice stays outside claim evidence and a removed message cannot support a Brief", () => {
	const pack = buildEvidencePack({ mailboxId: draftInput.mailboxId, thread, voice: ["The cost is 10 EGP."] });
	assert.ok(pack.voice?.length);
	assert.ok(!pack.evidence.some(({ text }) => text.includes("10 EGP")));
	assert.deepEqual(renderBriefLines([{ text: thread[0]!.body, cites: ["deleted"] }], pack.evidence), []);
});

test("a draft click still writes on FYI, a warm result shares the same cache, and prompt edits miss", async () => {
	const f = fixture([{ lines: [{ kind: "action", action: "thanks" }] }, { lines: [{ kind: "action", action: "question" }] }]);
	const base = { ...draftInput, thread };
	const automatic = { ...base, alreadyNeedsReply: true, request: { ...base.request, automatic: true } };
	const warm = await makeDraft(f.env, automatic);
	assert.equal((await makeDraft(f.env, { ...automatic, cachedOnly: true }))?.text, warm.text);
	assert.equal((await makeDraft(f.env, base)).text, warm.text);
	assert.equal(f.calls(), 1);
	await runAiFrame(f.env, { feature: "writing_draft", mailboxId: base.mailboxId, actorUserId: base.actorUserId },
		{ prompt: "Updated prompt", pack: {}, decode: (body) => body });
	assert.equal(f.calls(), 2);
});

test("partial JSON cannot stream an incomplete claim or a fabricated number", () => {
	const evidence: Evidence[] = [{ id: "3", kind: "ask", status: "open", messageId: "mail", side: "us", text: "The price is 20 EGP." }];
	const first = '{"kind":"claim","text":"The price is 200 EGP.","cites":["3"]}';
	const second = '{"kind":"claim","text":"The price is 20 EGP.","cites":["3"]}';
	const partial = `{"lines":[${first},${second.slice(0, -1)}`;
	const options = { language: "English" as const, following: false };
	const preview = renderDraftLines(streamedEntries(partial, "lines"), evidence, options);
	assert.deepEqual(preview.map(({ source }) => source), ["owner"]);
	assert.equal(preview.some(({ text }) => text.includes("200")), false);
	assert.deepEqual(renderDraftLines(streamedEntries(`{"lines":[${first},${second}]}`, "lines"), evidence, options).map(({ source }) => source), ["owner", "evidence"]);
});

test("a paid parse failure retries once on another model, and a cached retry costs no extra call", async () => {
	const f = fixture(["invalid", { lines: [{ kind: "owner", slot: "times" }] }]);
	const input = { ...draftInput, thread };
	const draft = await makeDraft(f.env, input);
	assert.ok(draft.ownerBlanks.some(({ label }) => label.includes("times")));
	assert.equal(f.calls(), 2);
	assert.deepEqual(await makeDraft(f.env, input), draft);
	assert.equal(f.calls(), 2);
});

test("separate cache clients share one paid inference through the database lease", async () => {
	const f = fixture([{ lines: [{ kind: "action", action: "thanks" }] }]);
	const { sqliteD1 } = await import("./sqlite-d1.mjs");
	const actor = { feature: "draft_lease_test", mailboxId: draftInput.mailboxId, actorUserId: draftInput.actorUserId };
	const input = { prompt: "Choose thanks.", pack: { source: "Owner message" }, decode: (body: unknown) => body };
	const secondEnv = { ...f.env, DB: sqliteD1(f.database) };
	const [one, two] = await Promise.all([runAiFrame(f.env, actor, input), runAiFrame(secondEnv, actor, input)]);
	assert.deepEqual(one, two);
	assert.equal(f.calls(), 1);
	assert.equal(f.database.prepare("SELECT count(*) AS n FROM ai_inference_leases").get()?.n, 0);
});

test("changing only the prompt invalidates the response cache", async () => {
	const f = fixture([{ answer: "First" }, { answer: "Second" }]);
	const actor = { feature: "draft_template_test", mailboxId: draftInput.mailboxId, actorUserId: draftInput.actorUserId };
	const frame = { pack: { target: "Message" }, decode: (body: unknown) => body };
	await runAiFrame(f.env, actor, { ...frame, prompt: "Pick the first answer." });
	const next = await runAiFrame(f.env, actor, { ...frame, prompt: "Pick the revised answer." });
	assert.deepEqual(next, { answer: "Second" });
	assert.equal(f.calls(), 2);
});

test("a late first model settles usage without replacing the retry that reached the user", async () => {
	const f = fixture([{ answer: "late" }, { answer: "retry" }]);
	const primary = "@cf/qwen/qwen3.8-27b";
	const provider = f.env.AI.run;
	const returning = Promise.withResolvers<void>();
	f.env.AI.run = (async (...args: Parameters<typeof provider>) => {
		const value = await provider(...args);
		if (String(args[0]) === primary) await returning.promise;
		return value;
	}) as typeof provider;
	const work: Promise<unknown>[] = [];
	const actor = { feature: "draft_retry_race", mailboxId: draftInput.mailboxId, actorUserId: draftInput.actorUserId };
	const frame = {
		model: primary, prompt: "Choose an answer.", pack: { target: "Message" }, timeout: 500,
		decode: (body: unknown) => body, defer: (pending: Promise<unknown>) => work.push(pending),
	};
	try {
		assert.deepEqual(await runAiFrame(f.env, actor, frame), { answer: "retry" });
	} finally {
		returning.resolve();
		await Promise.allSettled(work);
	}
	assert.deepEqual(await runAiFrame(f.env, actor, frame), { answer: "retry" });
	assert.equal(f.calls(), 2);
	assert.equal(f.database.prepare("SELECT count(*) AS n FROM ai_usage_events WHERE state = 'completed'").get()?.n, 2);
});
