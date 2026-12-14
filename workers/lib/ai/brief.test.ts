import { Folders } from "../../../shared/folders.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyMessage } from "../classify-message.ts";
import { conversationBrief } from "./conversation.ts";
import { buildEvidencePack, briefClaim } from "./evidence.ts";
import { fixture, mailboxId, thread } from "./writing-fixture.test.ts";

const messages = Array.from({ length: 60 }, (_, i) => ({
	...thread[0]!, id: `m-${i}`, body: i === 56 ? "The blue logo is approved, the green one is on hold." :
		i === 59 ? "I will send the timeline once the design team reviews it." : "We are still talking this through.",
}));
const choices = (text: string, mails = messages) => {
	const pack = buildEvidencePack({ mailboxId, thread: mails, targetId: mails.at(-1)?.id });
	const span = pack.evidence.find((item) => item.text === text);
	assert.ok(span);
	return { lines: [briefClaim(span)] };
};

test("a Brief opens from the cache, invalidates with new mail, and refreshes from the same evidence", async () => {
	const newest = [...messages, { ...messages[59]!, id: "m-60", body: "The revised timeline is attached." }];
	const f = fixture([choices(messages[56]!.body), choices(messages[59]!.body), choices(newest[60]!.body, newest)]);
	const first = await conversationBrief(f.env, mailboxId, "one", messages);
	assert.equal(first?.about.text, messages[56]!.body);
	assert.deepEqual(first?.about.citations, ["m-56"]);
	assert.deepEqual(await conversationBrief(f.env, mailboxId, "one", messages), first);
	const refreshed = await conversationBrief(f.env, mailboxId, "one", messages, undefined, false, true);
	assert.equal(refreshed?.about.text, messages[59]!.body);
	assert.equal((await conversationBrief(f.env, mailboxId, "one", newest))?.about.text, newest[60]!.body);
	assert.equal(f.calls(), 3);
});

test("a Brief for automation or junk incurs no provider call", async () => {
	const f = fixture([]);
	const latest = { ...thread[0]!, classification: classifyMessage({ sender: "no-reply@example.com", subject: "Update" }) };
	assert.equal(await conversationBrief(f.env, mailboxId, "updates", [latest]), null);
	assert.equal(await conversationBrief(f.env, mailboxId, "junk", [...messages, { ...latest, folderId: Folders.JUNK }]), null);
	assert.equal(f.calls(), 0);
});

test("a changed amount and an invented commitment disappear from the Brief", async () => {
	const quote = { ...messages[59]!, body: "Our quote is EGP 120,000 before VAT." };
	const mails = [...messages.slice(0, -1), quote];
	const allowed = choices(quote.body, mails).lines[0]!;
	const f = fixture([{ lines: [
		{ ...allowed, text: "Our quote is EGP 220,000 before VAT." }, allowed,
		{ ...allowed, text: "They will pay on Friday." },
	] }]);
	const brief = await conversationBrief(f.env, mailboxId, "quote", mails);
	assert.equal(brief?.about.text, quote.body);
	assert.deepEqual(brief?.context, []);
});

test("a Brief the model could not write fails visibly instead of repeating the subject", async () => {
	const f = fixture([]);
	await assert.rejects(conversationBrief(f.env, mailboxId, "one", messages));
});
