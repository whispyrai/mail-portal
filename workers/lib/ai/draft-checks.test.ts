import { test } from "node:test";
import assert from "node:assert/strict";
import { makeDraft } from "./drafts.ts";
import { draftInput, fixture, mailboxId, reply, thread } from "./writing-fixture.test.ts";

test("a draft with a fill-in placeholder is written again without it", async () => {
	const f = fixture([reply("Hi,\n\nHere are our details.\nAddress: [Insert Full Address]"), reply("Hi,\n\nThanks for the onboarding steps.")]);
	const draft = await makeDraft(f.env, { ...draftInput, thread: [{ ...thread[0]!, body: "Please send your company details for the vendor portal." }] });
	assert.equal(draft.text, "Hi,\n\nThanks for the onboarding steps.");
});

test("a reply to a form fills the fields our side has given and leaves every other field to follow", async () => {
	const f = fixture([reply([
		"Hi Robin,", "", "Here are the details:", "",
		"Company name: Studio Nine",
		"Service to provide: Production of campaign films, social content and post-production",
		"Organization/Individual: Organization",
		"Address: 12 Nile Street, Cairo",
		"Contact email: writer@example.com",
	].join("\n"))]);
	const draft = await makeDraft(f.env, { ...draftInput, thread: [
		{ ...thread[0]!, id: "sent", sender: mailboxId, folderId: "sent", subject: "Supplier registration",
			body: "Studio Nine is a young production company delivering campaign films, social content and post-production." },
		{ ...thread[0]!, senderName: "Robin", subject: "Re: Supplier registration", body: [
			"Kindly provide the following information to be invited to our new vendor portal:", "",
			"Company name:", "", "Service to provide:", "", "Organization/Individual:", "", "Address:", "", "Contact email:", "", "Phone:", "", "Kind regards",
		].join("\n") },
	] });
	for (const line of ["Company name: Studio Nine", "Service to provide: Production of campaign films", "Organization/Individual: Organization",
		"Address: to follow", "Contact email: writer@example.com", "Phone: to follow"]) assert.ok(draft.text.includes(line), line);
	assert.doesNotMatch(draft.text, /Nile|Kindly provide/);
	assert.equal(f.calls(), 1);
});

test("a grounded draft the check only wanted improved is kept when no attempt does better", async () => {
	const advice = { unsupported: [], retry: "Thank them for the specific offer." };
	const f = fixture([reply("Hi Stefan,\n\nThanks for the offer to feature us."), reply("Hi Stefan,\n\nThanks for the offer."), reply("Hi Stefan,\n\nThanks.")],
		Array.from({ length: 8 }, () => advice));
	const draft = await makeDraft(f.env, { ...draftInput, thread: [{ ...thread[0]!, senderName: "Stefan", body: "We can feature your launch to 10,000 voters." }] });
	assert.equal(draft.text, "Hi Stefan,\n\nThanks for the offer to feature us.");
});

test("a draft that claims what nothing supports is kept without that sentence when no retry does better", async () => {
	const placeholder = reply("Hi,\n\nOur address: [Insert Full Address]");
	const f = fixture([reply("Hi,\n\nThanks for the agenda. We've booked the studio for the shoot."), placeholder, placeholder]);
	const draft = await makeDraft(f.env, { ...draftInput, thread: [{ ...thread[0]!, body: "Here is the agenda for our meeting." }] });
	assert.equal(draft.text, "Hi,\n\nThanks for the agenda.");
});

test("a long quote proving a claim never costs the draft", async () => {
	const brief = `Fresh Fridge talks to three audiences at once: people who never tried the category, people who tried it and left, and people already buying narrowly. ${"The brief explains why they left and what has changed since then. ".repeat(2)}`;
	const f = fixture([reply("Hi,\n\nThanks for the Fresh Fridge brief.", ["one"], [{ source: "one", quote: brief.trim() }])]);
	const draft = await makeDraft(f.env, { ...draftInput, thread: [{ ...thread[0]!, body: brief }] });
	assert.equal(draft.text, "Hi,\n\nThanks for the Fresh Fridge brief.");
	assert.equal(f.calls(), 1);
});

test("waiting for their reply is no promise that needs proof", async () => {
	const f = fixture([reply("Hi,\n\nThanks for the update. We’ll keep an eye out for your reply and are happy to talk whenever suits you.")]);
	const draft = await makeDraft(f.env, { ...draftInput, thread: [{ ...thread[0]!, body: "Thanks for the production offer. Our team will review it and get back to you if needed." }] });
	assert.equal(draft.text, "Hi,\n\nThanks for the update. We’ll keep an eye out for your reply and are happy to talk whenever suits you.");
});
