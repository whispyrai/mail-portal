import { test } from "node:test";
import assert from "node:assert/strict";
import { isReplyableDraftMail } from "./replyable-mail.ts";

const thread = [{ id: "one", sender: "prospect@example.com", subject: "Demo", body: "Can we discuss the CRM?" }];

test("calendar invitations are answered with RSVP, not a drafted reply", () => {
	const invite = { sender: "Kholoud <kholoud@breadfast.com>", subject: "Updated invitation: Fresh fridge creative @ Tue Oct 6, 2026 5pm - 5:30pm (GMT+3) (rawan@marquista.co)", body: "Join with Google Meet" };
	assert.equal(isReplyableDraftMail(invite), false);
	assert.equal(isReplyableDraftMail({ ...invite, subject: "Fresh fridge creative", rawHeaders: JSON.stringify([{ key: "X-Google-Calendar-Notification", value: "Invitation" }]) }), false);
	assert.equal(isReplyableDraftMail({ ...invite, subject: "Invitation to pitch for our campaign" }), true);
});

test("an advance-fee offer from free mail gets no reply draft; a client's budget does", () => {
	const scam = { sender: "schneiderwilliams1@gmail.com", subject: "Private Investment Proposition", body: "A top VIP needs a fund manager to receive the sum of US$700M (Seven Hundred Million Dollars Only)." };
	assert.equal(isReplyableDraftMail(scam), false);
	assert.equal(isReplyableDraftMail({ ...scam, sender: "buyer@gmail.com", body: "Our budget is $2 million for the compound launch." }), true);
});

test("CRM notices are skipped without suppressing a human conversation from the same address", () => {
	const from = { ...thread[0]!, sender: "hello@whispyrai.com" };
	for (const subject of ["New leads assigned", "Your WhatsApp connection failed", "A colleague mentioned you"]) {
		assert.equal(isReplyableDraftMail({ ...from, subject }), false, subject);
	}
	assert.equal(isReplyableDraftMail({ ...from,
		body: "Open this lead in Whispyr. Questions? hello@whispyrai.com © 2026 Whispyr AI",
	}), false);
	assert.equal(isReplyableDraftMail({ ...from, subject: "Re: Demo" }), true);
});

test("list, bulk, notification and transactional broadcasts are not reply cases", () => {
	const mail = { ...thread[0]!, sender: "events@example.com", subject: "Application update", body: "Thanks for applying." };
	const withHeaders = (...pairs: [string, string][]) =>
		({ ...mail, rawHeaders: JSON.stringify(pairs.map(([key, value]) => ({ key, value }))) });
	assert.equal(isReplyableDraftMail(withHeaders(["List-Unsubscribe", "<mailto:leave@example.com>"])), false);
	assert.equal(isReplyableDraftMail(withHeaders(["Precedence", " BULK "])), false);
	assert.equal(isReplyableDraftMail(withHeaders(["Reply-To", "Notifications <notifications+events@example.com>"])), false);
	const transport = withHeaders(["X-Mandrill-User", "provider"], ["X-Report-Abuse", "abuse@example.com"]);
	assert.equal(isReplyableDraftMail(transport), false);
	const humanReplyTo = withHeaders(["X-Mandrill-User", "provider"], ["X-Report-Abuse", "abuse@example.com"], ["Reply-To", "Taylor <taylor@example.com>"]);
	assert.equal(isReplyableDraftMail({ ...humanReplyTo, body: mail.body + "\nUnsubscribe" }), false);
	assert.equal(isReplyableDraftMail(humanReplyTo), true);
});
