import { test } from "node:test";
import assert from "node:assert/strict";
import { isMachineMail, listSenderTrust, qualifiesForBrief, senderTrust } from "./mail-signals.ts";

test("Meta is verified only with Cloudflare perimeter authentication and a Meta domain", () => {
	const start = { key: "received", value: "from mail.example by cloudflare-email.net with ESMTP" };
	const pass = { key: "authentication-results", value: "mx.cloudflare.net; dkim=pass header.d=facebookmail.com; spf=pass smtp.mailfrom=notice@facebookmail.com; dmarc=pass header.from=facebookmail.com" };
	const mail = { sender: "notice@facebookmail.com", subject: "Your WhatsApp Business account has been disabled" };
	assert.equal(senderTrust({ ...mail, rawHeaders: JSON.stringify([start, pass]) }), "verified_meta");
	assert.equal(senderTrust({ ...mail, rawHeaders: JSON.stringify([pass]) }), "suspected_phishing");
	assert.equal(senderTrust({ ...mail, rawHeaders: JSON.stringify([start, { key: "received", value: "by attacker.invalid" }, pass]) }), "suspected_phishing");
	assert.equal(senderTrust({ ...mail, sender: "notice@facebookmail.com.attacker.invalid", rawHeaders: JSON.stringify([start, pass]) }), "suspected_phishing");
	assert.equal(senderTrust({ sender: "person@example.com", subject: "Dinner tomorrow" }), null);
});

test("automated notices do not get briefs", () => {
	const mail = { sender: "team@whispyrcrm.com", subject: "Don't forget to check your tasks", body: "Reminder ".repeat(600) };
	assert.equal(isMachineMail(mail), true);
	assert.equal(qualifiesForBrief([mail, mail, mail]), false);
});

test("the observed work-mail login and receipt senders go to Updates", () => {
	assert.equal(isMachineMail({ sender: "access@workos-mail.com", subject: "Sign in to Axiom" }), true);
	assert.equal(isMachineMail({ sender: "upcoming-invoice@wispr.ai", subject: "Your upcoming invoice" }), true);
	assert.equal(isMachineMail({ sender: "hello@whispyrai.com", subject: "Don't forget your tasks" }), true);
});

test("an off-domain Blue Badge alert is visible as Suspicious and cannot create an action Brief", () => {
	const mail = { sender: "notice@unrelated.example", subject: "Facebook Notification: Protect Your Business",
		body: "Activate Meta Verified Blue Badge. ".repeat(100) };
	assert.equal(senderTrust(mail), "suspected_phishing");
	assert.equal(listSenderTrust({ ...mail, folder_id: "suspicious" }), "suspected_phishing");
	assert.equal(qualifiesForBrief([mail, { ...mail, subject: "Hello" }, { ...mail, subject: "Re: Hello" }]), false);
});
