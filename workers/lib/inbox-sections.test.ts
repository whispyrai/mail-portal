import { test } from "node:test";
import assert from "node:assert/strict";
import { needsAction, sections, type MachineRow, type PeopleFact } from "./inbox-sections.ts";

const DAY = 24 * 60 * 60 * 1000;
const at = (day: number) => new Date(Date.UTC(2026, 11, 1) + day * DAY).toISOString();
let next = 0;
const person = (mailboxId: string, address: string, fact: Partial<PeopleFact> & { day: number }): PeopleFact & { mailboxId: string } => ({
	mailboxId, conversation_id: `c${++next}`, latest_email_id: `e${next}`, latest_at: at(fact.day), address,
	ai_label: null, outreach: null, unread: 1, they_wrote_last: 1, we_wrote: 0, first_at: at(fact.day), decision: null, ...fact,
});
const machine = (address: string, name: string, subject: string, day: number): MachineRow & { mailboxId: string } => ({
	mailboxId: "hesham@x", conversation_id: `m${++next}`, latest_email_id: `me${next}`, latest_at: at(day), address, name, subject, unread: 1,
});

test("what you owe comes first; first-time cold senders fold into New Senders; everyone else is one line per sender", () => {
	const julia = person("hello@x", "julia@shop.example", { day: 8, ai_label: "needs_reply", first_at: at(-35) });
	const juliaEarlier = person("contact@x", "julia@shop.example", { day: -35, ai_label: "fyi", unread: 0, first_at: at(-35) });
	const sara = person("contact@x", "sara@buyers.example", { day: 7, ai_label: "needs_reply" });
	const nadeem = person("contact@x", "nadeem@agency.example", { day: 4, ai_label: "needs_reply", outreach: 1, first_at: at(2) });
	const jay = person("contact@x", "jay@seo.example", { day: 3, ai_label: "fyi", outreach: 1 });
	const answered = person("hesham@x", "client@cityedge.example", { day: 6, ai_label: "fyi", we_wrote: 1, outreach: null });
	const upstash = machine("billing@upstash.example", "Upstash", "Action Required - Upstash Payment Failure", 5);
	const upstashOld = machine("billing@upstash.example", "Upstash", "Action Required - Upstash Payment Failure", 1);
	const codes = [1, 2, 3].map((day) => machine("no-reply@tiktok.example", "TikTok", `${day}12345 is your TikTok code`, day));
	const result = sections([julia, juliaEarlier, sara, nadeem, jay, answered], [upstash, upstashOld, ...codes],
		new Set(["hello@x", "contact@x", "hesham@x"]), new Set(), Date.parse(at(10)));

	assert.deepEqual(result.needsYou.map((ref) => ref.conversationId), [julia.conversation_id, sara.conversation_id, upstash.conversation_id]);
	assert.deepEqual(result.newSenders.map((ref) => ref.conversationId), [nadeem.conversation_id, jay.conversation_id]);
	const tiktok = result.bundles.find((bundle) => bundle.name === "TikTok")!;
	assert.equal(tiktok.items.length, 3, "login codes stay together in Everything Else");
	assert.ok(result.bundles.some((bundle) => bundle.items.some((ref) => ref.conversationId === upstashOld.conversation_id)), "an older notice folds under its sender");
	assert.ok(result.bundles.some((bundle) => bundle.address === "client@cityedge.example"));
	assert.ok(!result.bundles.some((bundle) => bundle.address === "nadeem@agency.example"));
});

test("a notice asking for action stays in Needs You for two weeks, then folds under its sender", () => {
	const stale = machine("billing@anthropic.example", "Anthropic", "$200.00 payment to Anthropic, PBC was unsuccessful", -30);
	const result = sections([], [stale], new Set(["hesham@x"]), new Set(), Date.parse(at(10)));
	assert.equal(result.needsYou.length, 0);
	assert.equal(result.bundles[0]?.items.length, 1);
});

test("a decision is for good: an allowed sender is owed, a blocked one is not new", () => {
	const allowed = person("contact@x", "maulik@studio.example", { day: 2, ai_label: "fyi", outreach: 1, decision: "allowed", unread: 0 });
	const result = sections([allowed], [], new Set(["contact@x"]), new Set());
	assert.deepEqual(result.needsYou.map((ref) => ref.conversationId), [allowed.conversation_id]);
	assert.equal(result.newSenders.length, 0);
});

test("a narrowed Inbox shows one mailbox but still knows senders from the others", () => {
	const earlier = person("contact@x", "julia@shop.example", { day: -35, ai_label: "fyi", unread: 0, outreach: 1 });
	const now = person("hello@x", "julia@shop.example", { day: 8, ai_label: "fyi", outreach: 1, first_at: at(8) });
	const result = sections([earlier, now], [], new Set(["hello@x"]), new Set());
	assert.equal(result.newSenders.length, 0, "she wrote a month ago to another mailbox: not a first contact");
	assert.deepEqual(result.bundles.map((bundle) => bundle.items.map((ref) => ref.mailboxId)), [["hello@x"]]);
});

test("a conversation shown under Waiting on Them is not repeated in Everything Else", () => {
	const waiting = person("contact@x", "buyer@example.com", { day: 1, ai_label: "waiting", unread: 0, we_wrote: 1 });
	const result = sections([waiting], [], new Set(["contact@x"]), new Set([`contact@x\n${waiting.conversation_id}`]));
	assert.equal(result.bundles.length, 0);
});

test("notices that ask for action are told from the rest by their subject", () => {
	for (const subject of ["Action Required - Upstash Payment Failure", "Low balance alert", "$30.17 payment to Upstash, Inc. was unsuccessful", "Your card was declined", "Final notice"]) {
		assert.equal(needsAction(subject), true, subject);
	}
	for (const subject of ["671832 is your 6-digit code", "Your receipt #1965", "Weekly error digest", "Payment received, thank you"]) {
		assert.equal(needsAction(subject), false, subject);
	}
});

test("with no AI answer, reading a conversation keeps it owed until we reply", () => {
	const read = person("contact@x", "sara@buyers.example", { day: 3, unread: 0, they_wrote_last: 1 });
	const replied = person("contact@x", "omar@buyers.example", { day: 3, unread: 0, they_wrote_last: 0, we_wrote: 1 });
	const result = sections([read, replied], [], new Set(["contact@x"]), new Set(), Date.parse(at(4)));
	assert.deepEqual(result.needsYou.map((ref) => ref.conversationId), [read.conversation_id]);
});

test("a saved draft does not answer a conversation; a sent reply does", async () => {
	const { DatabaseSync } = await import("node:sqlite");
	const { mailboxMigrations } = await import("../durableObject/migrations.ts");
	const { applySqliteMigrations } = await import("../testing/sqlite-migrations.test.ts");
	const { PEOPLE_FACTS_SQL } = await import("./inbox-sections.ts");
	const db = new DatabaseSync(":memory:");
	applySqliteMigrations(db, mailboxMigrations);
	const insert = db.prepare(`INSERT INTO emails (id, thread_id, folder_id, date, sender, recipient, subject, body) VALUES (?, ?, ?, ?, ?, ?, 'Viewing', 'Is Sunday free?')`);
	insert.run("asked", "drafted", "inbox", at(1), "sara@buyers.example", "contact@x");
	insert.run("draft", "drafted", "draft", at(2), "contact@x", "sara@buyers.example");
	insert.run("asked-2", "replied", "inbox", at(1), "omar@buyers.example", "contact@x");
	insert.run("reply", "replied", "sent", at(2), "contact@x", "omar@buyers.example");
	const facts = db.prepare(PEOPLE_FACTS_SQL).all() as PeopleFact[];
	assert.deepEqual(facts.map((fact) => [fact.conversation_id, fact.they_wrote_last]).sort(), [["drafted", 1], ["replied", 0]]);
	db.close();
});
