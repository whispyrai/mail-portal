import { test } from "node:test";
import assert from "node:assert/strict";
import { accountNotice } from "../../shared/account-notice.ts";
import { sections, type MachineRow, type PeopleFact } from "./inbox-sections.ts";
import { senderVerified } from "./ai/mail-signals.ts";

const DAY = 24 * 60 * 60 * 1000;
const at = (day: number) => new Date(Date.UTC(2026, 11, 1) + day * DAY).toISOString();
let next = 0;
const person = (mailboxId: string, address: string, fact: Partial<PeopleFact> & { day: number }): PeopleFact & { mailboxId: string } => ({
	mailboxId, conversation_id: `c${++next}`, latest_email_id: `e${next}`, latest_at: at(fact.day), address,
	ai_label: null, outreach: null, unread: 1, owed: "us", read: 0, seq: 1, we_wrote: 0, first_at: at(fact.day), decision: null, ...fact,
});
const machine = (address: string, name: string, subject: string, day: number): MachineRow & { mailboxId: string } => ({
	mailboxId: "hesham@x", conversation_id: `m${++next}`, latest_email_id: `me${next}`, latest_at: at(day), address, name, subject, unread: 1, owed: "nobody", read: 0, seq: 1,
});

test("what you owe comes first; first-time cold senders fold into New Senders; everyone else is one line per sender", () => {
	const julia = person("hello@x", "julia@shop.example", { day: 8, ai_label: "needs_reply", first_at: at(-35) });
	const juliaEarlier = person("contact@x", "julia@shop.example", { day: -35, ai_label: "fyi", owed: "nobody", unread: 0, first_at: at(-35) });
	const sara = person("contact@x", "sara@buyers.example", { day: 7, ai_label: "needs_reply" });
	const nadeem = person("contact@x", "nadeem@agency.example", { day: 4, ai_label: "needs_reply", outreach: 1, first_at: at(2) });
	const jay = person("contact@x", "jay@seo.example", { day: 3, ai_label: "fyi", owed: "nobody", outreach: 1 });
	const answered = person("hesham@x", "client@cityedge.example", { day: 6, ai_label: "fyi", owed: "nobody", we_wrote: 1, outreach: null });
	const upstash = machine("billing@upstash.example", "Upstash", "Action Required - Upstash Payment Failure", 5);
	const upstashOld = machine("billing@upstash.example", "Upstash", "Action Required - Upstash Payment Failure", 1);
	const codes = [1, 2, 3].map((day) => machine("no-reply@tiktok.example", "TikTok", `${day}12345 is your TikTok code`, day));
	const result = sections([julia, juliaEarlier, sara, nadeem, jay, answered], [upstash, upstashOld, ...codes],
		new Set(["hello@x", "contact@x", "hesham@x"]), Date.parse(at(10)));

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
	const result = sections([], [stale], new Set(["hesham@x"]), Date.parse(at(10)));
	assert.equal(result.needsYou.length, 0);
	assert.equal(result.bundles[0]?.items.length, 1);
});

test("a decided sender is never a first contact: allowed, they go to Needs You", () => {
	const allowed = person("contact@x", "maulik@studio.example", { day: 2, ai_label: "fyi", outreach: 1, decision: "allowed", unread: 0 });
	const result = sections([allowed], [], new Set(["contact@x"]));
	assert.deepEqual(result.needsYou.map((ref) => ref.conversationId), [allowed.conversation_id]);
	assert.equal(result.newSenders.length, 0);
});

test("a narrowed Inbox shows one mailbox but still knows senders from the others", () => {
	const earlier = person("contact@x", "julia@shop.example", { day: -35, ai_label: "fyi", owed: "nobody", unread: 0, outreach: 1 });
	const now = person("hello@x", "julia@shop.example", { day: 8, ai_label: "fyi", owed: "nobody", outreach: 1, first_at: at(8) });
	const result = sections([earlier, now], [], new Set(["hello@x"]));
	assert.equal(result.newSenders.length, 0, "she wrote a month ago to another mailbox: not a first contact");
	assert.deepEqual(result.bundles.map((bundle) => bundle.items.map((ref) => ref.mailboxId)), [["hello@x"]]);
});

test("a conversation waiting on them is Waiting on Them, never repeated in Needs You or Everything Else", () => {
	const waiting = person("contact@x", "buyer@example.com", { day: 1, owed: "them", unread: 0, we_wrote: 1 });
	const notice = { ...machine("billing@upstash.example", "Upstash", "Action Required - Upstash Payment Failure", 1), owed: "them" as const };
	const result = sections([waiting], [notice], new Set(["contact@x", "hesham@x"]), Date.parse(at(2)));
	assert.deepEqual([result.needsYou, result.bundles], [[], []]);
});

test("account notices are told from the rest by their subject, urgent ones apart", () => {
	for (const subject of ["Your WhatsApp Business Account has been disabled", "Action Required - Upstash Payment Failure", "$30.17 payment to Upstash, Inc. was unsuccessful",
		"Your card was declined", "Security alert", "Sending has been disabled for your Zoho account", "تم تعطيل حسابك"]) {
		assert.equal(accountNotice(subject), "urgent", subject);
	}
	for (const subject of ["Low balance alert", "Final notice", "Your card expires soon", "Action required: verify your domain"]) {
		assert.equal(accountNotice(subject), "action", subject);
	}
	for (const subject of ["671832 is your 6-digit code", "Your receipt #1965", "Weekly error digest", "Payment received, thank you"]) {
		assert.equal(accountNotice(subject), null, subject);
	}
});

test("an urgent notice its sender signed ranks above everything owed and stays for ninety days", () => {
	const sara = person("contact@x", "sara@buyers.example", { day: 9, ai_label: "needs_reply" });
	const balance = machine("billing@twilio.example", "Twilio", "Low balance alert", 8);
	const disabled = { ...machine("noreply@whatsapp.example", "WhatsApp", "Your WhatsApp Business Account has been disabled", -60), urgent: true };
	const result = sections([sara], [balance, disabled], new Set(["contact@x", "hesham@x"]), Date.parse(at(10)));
	assert.deepEqual(result.needsYou.map((ref) => ref.conversationId), [disabled.conversation_id, sara.conversation_id, balance.conversation_id]);
	assert.deepEqual(result.urgent.map((ref) => ref.conversationId), [disabled.conversation_id]);
	const gone = sections([], [disabled], new Set(["hesham@x"]), Date.parse(at(40)));
	assert.equal(gone.needsYou.length, 0, "after ninety days it folds under its sender");
});

test("a sender is verified by our MX's DMARC pass on their From domain, or a DKIM signature of their own domain", () => {
	const headers = (auth: string) => JSON.stringify([{ key: "Authentication-Results", value: auth }]);
	assert.equal(senderVerified("WhatsApp <noreply@business.whatsapp.com>", headers("mx.cloudflare.net; dkim=pass header.d=whatsapp.com; spf=pass")), true);
	assert.equal(senderVerified("billing@upstash.com", headers("mx.cloudflare.net; dmarc=pass header.from=upstash.com")), true);
	assert.equal(senderVerified("security@paypa1.example", headers("mx.cloudflare.net; dkim=pass header.d=mailer.example; dmarc=fail header.from=paypa1.example")), false);
	assert.equal(senderVerified("billing@upstash.com", headers("evil.example; dmarc=pass header.from=upstash.com")), false, "only our MX's verdict counts");
	assert.equal(senderVerified("billing@upstash.com", null), false);
});

test("the Inbox reads who owes what from each conversation's state: a draft or a read answers nothing, a reply does, Done leaves", async () => {
	const { DatabaseSync } = await import("node:sqlite");
	const { mailboxMigrations } = await import("../durableObject/migrations.ts");
	const { applySqliteMigrations, sqlStorage } = await import("../testing/sqlite-migrations.test.ts");
	const { apply, settleQueued } = await import("../durableObject/commands.ts");
	const { PEOPLE_FACTS_SQL } = await import("./inbox-sections.ts");
	const db = new DatabaseSync(":memory:");
	applySqliteMigrations(db, mailboxMigrations);
	const sql = sqlStorage(db);
	const insert = db.prepare(`INSERT INTO emails (id, thread_id, folder_id, date, sender, recipient, subject, body, read) VALUES (?, ?, ?, ?, ?, ?, 'Viewing', 'Is Sunday free?', ?)`);
	const arrive = (id: string, conversation: string, kind: "inbox" | "sent", day: number, other: string, read = 0) => {
		insert.run(id, conversation, kind, at(day), kind === "inbox" ? other : "contact@x", kind === "inbox" ? "contact@x" : other, read);
		apply(sql, { actor: { kind: "system" }, command: { kind: "arrive", emailId: id, arrival: kind === "inbox" ? "received" : "sent" }, conversationIds: [conversation] });
	};
	arrive("asked", "drafted", "inbox", 1, "sara@buyers.example");
	insert.run("draft", "drafted", "draft", at(2), "contact@x", "sara@buyers.example", 1);
	arrive("asked-2", "replied", "inbox", 1, "omar@buyers.example");
	arrive("reply", "replied", "sent", 2, "omar@buyers.example");
	arrive("seen", "read", "inbox", 1, "nadia@buyers.example", 1);
	db.prepare("INSERT INTO sender_decisions (address, decision, decided_at) VALUES ('maulik@studio.example', 'allowed', ?)").run(at(0));
	arrive("pitch", "allowed", "inbox", 1, "maulik@studio.example");
	db.prepare("UPDATE conversations SET ai_label = 'fyi' WHERE id = 'allowed'").run();
	settleQueued(sql, "label");
	arrive("closed", "done", "inbox", 1, "kareem@buyers.example");
	apply(sql, { actor: { kind: "user", id: "u-hesham" }, command: { kind: "place", place: "done" }, conversationIds: ["done"] });
	const facts = db.prepare(PEOPLE_FACTS_SQL).all() as PeopleFact[];
	assert.deepEqual(facts.map((fact) => [fact.conversation_id, fact.owed]).sort(), [["allowed", "us"], ["drafted", "us"], ["read", "us"], ["replied", "them"]]);
	db.close();
});
