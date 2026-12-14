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
	const automatic = { ...base, alreadyNeedsReply: true, mode: "background" as const };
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
	const { sqliteD1 } = await import("../../testing/sqlite-d1.mjs");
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

test("conversational kinds cannot smuggle factual claims or promises", () => {
	const options = { language: "English" as const, following: false, policy: "Offer a quick walkthrough." };
	const render = (kind: string, text: string) => renderDraftLines([{ kind, text }], [], options)[0];
	assert.equal(render("question", "Could you share your timeline and budget?")?.source, "shell");
	assert.equal(render("acknowledgement", "Thanks for sharing the details.")?.source, "shell");
	assert.equal(render("next_step", "We'd be happy to set up a quick call.")?.source, "shell");
	assert.equal(render("pleasantry", "Hope you're doing well.")?.source, "shell");
	for (const [kind, text] of [
		["question", "Could you share your budget for the 15 seats?"],
		["question", "Could you confirm the call is on Friday?"],
		["question", "Could you tell Omar the integration is live?"],
		["question", "Could you confirm the platform syncs incoming calls?"],
		["next_step", "We will set up a quick call tomorrow."],
		["next_step", "We can continue on WhatsApp."],
		["pleasantry", "Looking forward to giving you the $50 discount."],
		["commitment", "We will send the deck."],
	]) assert.equal(render(kind!, text!)?.source, kind === "commitment" ? "owner" : undefined, text);
	// A thank-you that names a fact keeps only its thanks.
	for (const [kind, text, kept] of [
		["acknowledgement", "Thanks for your email. Your contract was approved.", "Thanks for your email."],
		["pleasantry", "Thank you for inviting me to the FDC Opening on September 22.", "Thank you for inviting me."],
		["acknowledgement", "Thanks for letting me know about the Supabase project pause.", "Thanks for letting me know."],
	]) assert.deepEqual(renderDraftLines([{ kind, text }], [], options).map((line) => [line.kind, line.text, line.source]), [["acknowledgement", kept, "shell"]], text);
	for (const text of ["Thanks for confirming our plan is free.", "Thanks for sending the company profile and showreel."]) {
		assert.deepEqual(renderDraftLines([{ kind: "acknowledgement", text }], [], options), [], text);
	}
	const arabic = { ...options, language: "Arabic" as const };
	assert.equal(renderDraftLines([{ kind: "question", text: "ممكن تبعت تفاصيل أكتر؟" }], [], arabic)[0]?.source, "shell");
	assert.deepEqual(renderDraftLines([{ kind: "acknowledgement", text: "شكراً على تأكيد السعر ١٠٠ جنيه." }], [], arabic), []);
});

test("commitments need an exact open promise from our side and a bulk opener cannot echo", () => {
	const text = "We will send the brief.";
	const evidence: Evidence[] = [
		{ id: "1", kind: "commitment", side: "us", status: "open", text, messageId: "ours" },
		{ id: "2", kind: "commitment", side: "them", status: "open", text, messageId: "theirs" },
		{ id: "3", kind: "commitment", side: "us", status: "fulfilled", text, messageId: "ours" },
		{ id: "4", kind: "body", side: "them", text: "Could you share the details?", messageId: "theirs" },
		{ id: "5", kind: "commitment", side: "us", status: "open", text: "Karim will send the brief.", messageId: "ours" },
	];
	const options = { language: "English" as const, following: false };
	const render = (kind: string, cites: string[]) => renderDraftLines([{ kind, text, cites }], evidence, options)[0];
	assert.equal(render("commitment", ["1"])?.source, "evidence");
	assert.equal(render("commitment", ["2"])?.source, "owner");
	assert.equal(render("commitment", ["3"])?.source, "owner");
	assert.equal(render("claim", ["1"])?.source, "owner");
	assert.equal(renderDraftLines([{ kind: "commitment", text: evidence[4]!.text, cites: ["5"] }], evidence, options)[0]?.source, "owner");
	assert.equal(renderDraftLines([{ kind: "question", text: evidence[3]!.text }], evidence, { ...options, bulk: true })[0]?.source, undefined);
});

test("relevant Sent capabilities are citable while historical prices and unrelated prose stay out", async () => {
	const reply = { ...thread[0]!, subject: "Lead assignment", body: "How do you assign incoming leads?" };
	const f = fixture([{ lines: [{ kind: "claim", text: "You can assign incoming leads to agents.", cites: ["sent-0"] }] }]);
	const draft = await makeDraft(f.env, { ...draftInput, thread: [reply], examples: [
		{ id: "a", subject: reply.subject, recipients: "other@example.com", body: "You can assign incoming leads to agents. You can assign 10 incoming leads for $50." },
		{ id: "b", subject: "Invoicing", recipients: "other@example.com", body: "You can export invoices." },
	] });
	assert.match(draft.text, /You can assign incoming leads to agents\./u);
	assert.equal(draft.claims[0]?.citations[0]?.messageId, "a");
	assert.deepEqual(draft.parts.body, [{ kind: "text", text: "You can assign incoming leads to agents." }]);
});

test("typed parts carry the greeting and stable owner blank IDs", async () => {
	const f = fixture([{ lines: [{ kind: "action", action: "thanks" }, { kind: "owner", slot: "times" }] }]);
	const draft = await makeDraft(f.env, { ...draftInput, thread });
	assert.equal(draft.parts.greeting, "Hello,");
	assert.deepEqual(draft.parts.body, [
		{ kind: "text", text: "Thanks for your email.\n" },
		{ kind: "blank", id: "two times that suit you:0", label: "two times that suit you" },
	]);
});
