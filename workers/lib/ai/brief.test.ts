import { test } from "node:test";
import assert from "node:assert/strict";
import { conversationBrief, classifyPeopleConversation, translateMessage } from "./conversation.ts";
import { writeBriefCorrection } from "./writing.ts";
import { pricedNeurons } from "./projection.ts";
import { fixture, mailboxId, thread } from "./writing-fixture.test.ts";

const briefContext = `The launch has several workstreams, and the details are currently scattered between the planning and operations teams. The latest review covered the staging environment, the event checklist, the equipment handoff and staffing for rehearsals. Operations has the old checklist and would like a clean copy before the people on site start their walkthrough. The contacts for the rehearsal are different from the contacts for the public launch. Please keep track of the open decisions here so that the person taking over this conversation doesn't have to look up all of the earlier planning notes. The final instructions should be clear to the people running the rehearsal.`;
const withBriefContext = (mail: typeof thread[number]) => ({ ...mail, body: `${mail.body}\n\n${briefContext}` });

test("briefs invalidate on new mail, citations are validated, Updates skip inference, and translation reopens cached", async () => {
	const cited = (id: string) => ({
		about: { text: "A demo", citations: [id] }, owedByUs: null, owedByThem: null, next: null,
	});
	const f = fixture([cited("1"), cited("4"), "English translation"]);
	const old = [withBriefContext(thread[0]), { ...thread[0], id: "two", body: "The demo was last week." }, { ...thread[0], id: "three", body: "The engineers joined us." }];
	assert.equal(await conversationBrief(f.env, mailboxId, "one", thread), null);
	assert.equal(await classifyPeopleConversation(f.env, { mailboxId, category: "updates", newest: thread[0], outgoing: false }), null);
	assert.deepEqual(await conversationBrief(f.env, mailboxId, "one", old), cited("one"));
	assert.deepEqual(await conversationBrief(f.env, mailboxId, "one", old), cited("one"));
	assert.deepEqual(await conversationBrief(f.env, mailboxId, "one", [...old, { ...thread[0], id: "four" }]), cited("four"));
	const arabic = { ...thread[0], body: "صباح الخير" };
	assert.deepEqual(await translateMessage(f.env, mailboxId, arabic), { language: "en", text: "English translation", truncated: false });
	assert.deepEqual(await translateMessage(f.env, mailboxId, arabic), { language: "en", text: "English translation", truncated: false });
	assert.equal(f.calls(), 3);
	assert.equal(pricedNeurons([10_400, 0, 10_400], 10_000), 800 * 0.000011);
});

test("Brief edits preserve sources and unedited fields, can be undone, and expire on new mail", async () => {
	const cited = (text: string, id = "1") => ({
		about: { text, citations: [id] }, owedByUs: null, owedByThem: null, next: null,
	});
	const original = { ...cited("Before", "2"), owedByThem: { text: "Send the agreed details.", citations: ["2"] } };
	const f = fixture([original, cited("After", "4")]);
	const messages = [withBriefContext(thread[0]), { ...thread[0], id: "two", body: "I will send the agreed details." }, { ...thread[0], id: "three", body: "Thanks for taking the time." }];
	const before = { ...original, about: { text: "Before", citations: ["two"] }, owedByThem: { text: "Send the agreed details.", citations: ["two"] } };
	assert.deepEqual(await conversationBrief(f.env, mailboxId, "one", messages), before);
	await writeBriefCorrection(f.env, mailboxId, "one", { edits: { about: "Focus on the demo" }, through: "three", previous: null });
	const corrected = { ...before, about: { ...before.about, text: "Focus on the demo" }, canUndo: true };
	assert.deepEqual(await conversationBrief(f.env, mailboxId, "one", messages), corrected);
	await writeBriefCorrection(f.env, mailboxId, "one", { edits: null, through: "three" });
	assert.deepEqual(await conversationBrief(f.env, mailboxId, "one", messages), before);
	await writeBriefCorrection(f.env, mailboxId, "one", { edits: { about: "Focus on the demo" }, through: "three" });
	assert.equal(f.calls(), 1);
	assert.deepEqual(await conversationBrief(f.env, mailboxId, "one", [...messages, { ...thread[0], id: "four" }]), cited("After", "four"));
	assert.equal(f.calls(), 2);
});

test("Brief keeps a concrete split decision and drops a repeated action", async () => {
	const f = fixture([{ about: { text: "Two workstreams", citations: ["1"] },
		owedByUs: { text: "Send the checklist", citations: ["3"] },
		next: { text: "Send the checklist tomorrow", citations: ["3"] } }]);
	const brief = await conversationBrief(f.env, mailboxId, "split", [
		withBriefContext({ ...thread[0]!, id: "1", body: "We have two workstreams to discuss." }),
		{ ...thread[0]!, id: "2", body: "The test track is approved, and the rollout is on hold until July." },
		{ ...thread[0]!, id: "3", sender: mailboxId, folderId: "sent", body: "I'll send the checklist tomorrow." },
	]);
	assert.match(brief?.about.text ?? "", /test track is approved.*rollout is on hold/);
	assert.ok(brief?.about.citations.includes("2"));
	assert.equal(brief?.next, null);
});

test("Brief keeps our quote and drops a payment suggestion with no cited invoice", async () => {
	const f = fixture([{ about: { text: "Payment of EGP 465,000", citations: ["2"] },
		owedByThem: { text: "Pay EGP 465,000", citations: ["1"] },
		next: { text: "Follow up on payment", citations: ["2"] } }]);
	const brief = await conversationBrief(f.env, mailboxId, "quote", [
		withBriefContext({ ...thread[0]!, id: "1", body: "Could you send a quotation?" }),
		{ ...thread[0]!, id: "2", sender: mailboxId, folderId: "sent", subject: "Production quotation", body: "Our quote is EGP 465,000 before VAT." },
		{ ...thread[0]!, id: "3", body: "Thanks, received." },
	]);
	assert.deepEqual(brief?.about, { text: "We quoted EGP 465,000 before VAT.", citations: ["2"] });
	assert.equal(brief?.owedByThem, null);
	assert.equal(brief?.next, null);
});

test("a long Brief includes early and current evidence and cites the original decision only once", async () => {
	const f = fixture([{
		about: { text: "The north entrance was approved and the south entrance is on hold.", citations: ["57", "57"] },
		owedByUs: null, owedByThem: { text: "Send the schedule once reviewed.", citations: ["60"] }, next: null,
	}]);
	const messages = Array.from({ length: 60 }, (_, i) => ({
		...thread[0]!, id: `m-${i + 1}`, body: i === 0 ? "Start planning the rollout at both entrances." :
			i === 56 ? "North entrance approved, south entrance on hold." :
			i === 59 ? "I will send the schedule once the building team reviews it." : "We are discussing how this will work.",
	}));
	const brief = await conversationBrief(f.env, mailboxId, "rollout", messages);
	assert.match(brief?.about.text ?? "", /^Send the schedule once reviewed\./);
	assert.deepEqual(brief?.about.citations, ["m-60", "m-57"]);
	assert.deepEqual(brief?.owedByThem?.citations, ["m-60"]);
	assert.match(JSON.stringify(f.prompts[0]), /Start planning the rollout/);
	assert.match(JSON.stringify(f.prompts[0]), /once the building team reviews it/);
});

test("a Brief drops any earlier tasks when the newest substantive response closes the case", async () => {
	const f = fixture([{
		about: { text: "No further action is required on the updated account.", citations: ["2"] },
		owedByUs: { text: "Send the form.", citations: ["1"] }, owedByThem: null, next: null,
	}]);
	const current = await conversationBrief(f.env, mailboxId, "closed", [
		withBriefContext({ ...thread[0]!, id: "asked", body: "Can you send us the final form?" }),
		{ ...thread[0]!, id: "closed", body: "We corrected the address. No further action is required." },
		{ ...thread[0]!, id: "survey", subject: "Re: Rate your conversation", body: "Please rate your conversation." },
	]);
	assert.deepEqual(current?.about.citations, ["closed"]);
	assert.equal(current?.owedByUs, null);
});

test("a Brief never suggests replying to our own outbound, and excludes self-tests", async () => {
	const f = fixture([{
		about: { text: "Asked about the final wording.", citations: ["2"] },
		owedByUs: { text: "Reply to our team.", citations: ["1"] },
		owedByThem: { text: "Confirm the wording.", citations: ["2"] },
		next: { text: "Respond to the sender.", citations: ["2"] },
	}]);
	const current = await conversationBrief(f.env, mailboxId, "report", [
		withBriefContext({ ...thread[0]!, id: "them", body: "Here is the draft wording for the launch report." }),
		{ ...thread[0]!, id: "us", sender: mailboxId, recipient: "prospect@example.com", folderId: "sent", body: "Could you confirm the wording by Thursday?" },
	]);
	assert.equal(current?.owedByUs, null);
	assert.deepEqual(current?.owedByThem?.citations, ["us"]);
	assert.equal(current?.next, null);
	assert.equal(await conversationBrief(f.env, mailboxId, "me", [
		{ ...thread[0]!, sender: mailboxId, recipient: mailboxId, body: "Can you see this self-sent test message?" },
	]), null);
});

test("the Brief keeps a directly owed replacement contact separate from other open work", async () => {
	const f = fixture([{ about: { text: "Waiting for the reservations sheet.", citations: ["1"] }, owedByUs: null,
		owedByThem: { text: "Send the reservations sheet.", citations: ["1"] }, next: null }]);
	const result = await conversationBrief(f.env, mailboxId, "owed", [
		{ ...thread[0]!, id: "sheet", body: "I'll send the reservations sheet after Finance signs off." },
		{ ...thread[0]!, id: "contact", body: "I owe you a replacement contact next week, the current rota is temporary." },
	]);
	assert.match(result?.owedByThem?.text ?? "", /replacement contact next week/);
	assert.deepEqual(result?.owedByThem?.citations, ["contact", "sheet"]);
});
