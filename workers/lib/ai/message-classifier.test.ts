import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyMessage, type ClassificationInput } from "../classify-message.ts";
import { messageTrust, messageTrustOf } from "../../../shared/message-classification.ts";
import { qualifiesForBrief as briefEligibility } from "./conversation.ts";

const perimeter = { key: "received", value: "from mail.example by cloudflare-email.net with ESMTP" };
const isMachineMail = (mail: ClassificationInput) => classifyMessage(mail).kind !== "person";
const arrivesAsJunk = (mail: ClassificationInput) => classifyMessage(mail).authenticity === "lookalike";
const senderTrust = (mail: ClassificationInput) => {
	const { authenticity } = classifyMessage(mail);
	return authenticity === "authenticated" ? "verified_meta" : authenticity === "lookalike" ? "suspected_phishing" : null;
};
const listSenderTrust = (mail: ClassificationInput & Parameters<typeof messageTrust>[0], rawHeaders?: string | null) =>
	messageTrust({ ...mail, classification: JSON.stringify(classifyMessage({ ...mail, rawHeaders })) });
const rulePeopleLabel = (mail: ClassificationInput, outgoing: boolean) => classifyMessage(mail, outgoing).label;
const qualifiesForBrief = (messages: (ClassificationInput & { body: string })[]) =>
	briefEligibility(messages.map((mail) => ({ ...mail, id: "fixture", classification: classifyMessage(mail) })));

test("Meta is verified only with Cloudflare perimeter authentication and a Meta domain", () => {
	const start = { key: "received", value: "from mail.example by cloudflare-email.net with ESMTP" };
	const pass = { key: "authentication-results", value: "mx.cloudflare.net; dkim=pass header.d=facebookmail.com; spf=pass smtp.mailfrom=notice@facebookmail.com; dmarc=pass header.from=facebookmail.com" };
	const mail = { sender: "notice@facebookmail.com", subject: "Your WhatsApp Business account has been disabled" };
	assert.equal(senderTrust({ ...mail, rawHeaders: JSON.stringify([start, pass]) }), "verified_meta");
	const notify = { key: "x-facebook-notify", value: "whatsapp_business_integrity_violation; mailid=U1" };
	const headers = JSON.stringify([start, pass, notify]);
	assert.equal(listSenderTrust({ ...mail, folder_id: "inbox" }, headers), "verified_meta_policy");
	assert.equal(listSenderTrust({ ...mail, subject: "Your WhatsApp Business account is violating policy" }, headers), "verified_meta_policy");
	assert.equal(listSenderTrust({ ...mail, subject: "تم تعطيل حساب واتساب للأعمال" }, headers), "verified_meta_policy");
	// Every notice from Meta's notification system is verified, whatever its subject says (v14 J9: a review that completed).
	assert.equal(listSenderTrust({ ...mail, subject: "Your WhatsApp Business account review was completed" }, headers), "verified_meta");
	assert.equal(listSenderTrust({ ...mail, subject: "Your Meta ads receipt (Account ID: 10000000000000001)" }, headers), "verified_meta");
	// Meta's marketing is genuine too, but a badge on it would only be noise.
	assert.equal(listSenderTrust({ ...mail, subject: "What's new in WhatsApp for Business — September 2026" }, JSON.stringify([start, pass])), null);
	assert.equal(listSenderTrust({ ...mail, place: "junk", junk_reason: "reported" }, headers), "reported");
	// An open message follows where its conversation is now, whatever it said when it was read.
	const open = { ...mail, classification: JSON.stringify(classifyMessage({ ...mail, rawHeaders: headers })) };
	const badge = messageTrust(open);
	assert.deepEqual([messageTrustOf({ ...open, sender_trust: badge }, "inbox"), messageTrustOf({ ...open, sender_trust: badge }, "junk")], [{ trust: badge, unsafe: false }, { trust: "junk", unsafe: true }]);
	assert.deepEqual([messageTrustOf({ ...open, sender_trust: "blocked" }, "junk"), messageTrustOf({ ...open, sender_trust: "blocked" }, "inbox")], [{ trust: "blocked", unsafe: true }, { trust: badge, unsafe: false }]);
	assert.equal(listSenderTrust({ ...mail, folder_id: "spam" }), "suspected_phishing");
	assert.equal(senderTrust({ ...mail, rawHeaders: JSON.stringify([pass]) }), "suspected_phishing");
	assert.equal(senderTrust({ ...mail, rawHeaders: JSON.stringify([start, { key: "received", value: "by attacker.invalid" }, pass]) }), "suspected_phishing");
	assert.equal(senderTrust({ ...mail, sender: "notice@facebookmail.com.attacker.invalid", rawHeaders: JSON.stringify([start, pass]) }), "suspected_phishing");
	assert.equal(senderTrust({ sender: "person@example.com", subject: "Dinner tomorrow" }), null);
});

test("any sender's account, billing and security mail is verified when signed for its own domain; its marketing is not", () => {
	const signed = (domain: string) => JSON.stringify([perimeter,
		{ key: "authentication-results", value: `mx.cloudflare.net; dkim=pass header.d=mail.${domain}; dmarc=pass header.from=${domain}` },
		{ key: "list-unsubscribe", value: `<https://${domain}/unsubscribe>` },
	]);
	const row = (sender: string, subject: string) => ({ folder_id: "inbox", sender, subject });
	assert.equal(listSenderTrust(row("receipts@stripe.com", "Your receipt from Upstash, Inc. #1000-0001"), signed("stripe.com")), "verified");
	assert.equal(listSenderTrust(row("billing@upstash.com", "Action Required - Upstash Payment Failure"), signed("upstash.com")), "verified");
	assert.equal(listSenderTrust(row("no-reply@mail.anthropic.com", "Security alert: a new device signed in to your Claude account"), signed("mail.anthropic.com")), "verified");
	assert.equal(listSenderTrust(row("news@upstash.com", "New in Upstash: faster queues and a new dashboard"), signed("upstash.com")), null);
	assert.equal(listSenderTrust(row("support@mail.anthropic.com", "Re: Question about my invoice"), signed("mail.anthropic.com")), null);
	assert.equal(listSenderTrust(row("billing@upstash.com", "Action Required - Upstash Payment Failure"),
		JSON.stringify([perimeter, { key: "authentication-results", value: "mx.cloudflare.net; dkim=pass header.d=mailer.example; dmarc=fail header.from=upstash.com" }])), "suspected_phishing");
	assert.equal(listSenderTrust(row("billing@upstash.com", "Action Required - Upstash Payment Failure"), null), null);
});

test("automated notices do not get briefs", () => {
	const mail = { sender: "team@whispyrcrm.com", subject: "Don't forget to check your tasks", body: "Reminder ".repeat(600) };
	assert.equal(isMachineMail(mail), true);
	assert.equal(qualifiesForBrief([mail, mail, mail]), false);
});

test("a two-line email or a short exchange reads itself and gets no Brief", () => {
	const ask = { sender: "nadia@buyers.example", subject: "Apartment, 2 bedrooms", body: "Hi, is there a 2-bedroom apartment ready now in the east district? Thanks, Nadia" };
	assert.equal(qualifiesForBrief([ask]), false);
	assert.equal(qualifiesForBrief([ask, { ...ask, sender: "contact@wiserchat.ai", body: "Yes, what budget do you have in mind?" }]), false);
	assert.equal(qualifiesForBrief([ask, ask, ask, ask]), true);
	assert.equal(qualifiesForBrief([{ ...ask, body: "We agreed the west rota goes out on Sunday. ".repeat(14) }]), true);
});

test("the observed work-mail login and receipt senders go to Updates", () => {
	assert.equal(isMachineMail({ sender: "access@workos-mail.com", subject: "Sign in to Axiom" }), true);
	assert.equal(isMachineMail({ sender: "upcoming-invoice@wispr.ai", subject: "Your upcoming invoice" }), true);
	assert.equal(isMachineMail({ sender: "hello@whispyrai.com", subject: "Don't forget your tasks" }), true);
});

test("an off-domain Blue Badge alert is visible as Junk and cannot create an action Brief", () => {
	const mail = { sender: "notice@unrelated.example", subject: "Facebook Notification: Protect Your Business",
		body: "Activate Meta Verified Blue Badge. ".repeat(100) };
	assert.equal(senderTrust(mail), "suspected_phishing");
	assert.equal(listSenderTrust({ ...mail, folder_id: "spam" }), "suspected_phishing");
	assert.equal(qualifiesForBrief([mail, { ...mail, subject: "Hello" }, { ...mail, subject: "Re: Hello" }]), false);
});

test("Arabic Meta lookalikes and fake legal notices are suspected phishing", () => {
	for (const mail of [
		{ sender: "support147@noreplyfacebook.win", senderName: "Meta for Business", subject: "إشعار من ميتا: يلزم التحقق لمنع الحذف النهائي لصفحتك العامة" },
		{ sender: "supportmail100@noreplyfacebook.com", senderName: "Meta Business Badge", subject: "تمت إضافة صفحتك رسميًا إلى قائمة الصفحات المؤهلة للحصول على شارة الصفحة الموثقة" },
		{ sender: "x@unrelated.example", subject: "تم رصد انتهاكات للمعايير على صفحتك على فيسبوك" },
		{ sender: "someone@gmail.com", senderName: "مكتب المحاماة", subject: "إشعار قانوني رسمي: استخدام غير مصرح به للملكية الفكرية" },
		{ sender: "counsel@meridianlaw.example", senderName: "Harborline Partners Law Firm", subject: "إشعار بخصوص استخدام مواد محمية بحقوق الملكية الفكرية" },
	]) assert.equal(senderTrust(mail), "suspected_phishing", mail.subject);
	assert.equal(senderTrust({ sender: "counsel@meridianlegal.example", senderName: "Meridian Legal LLP", subject: "Copyright notice" }), null);
	assert.equal(senderTrust({ sender: "client@gmail.com", senderName: "Nadia", subject: "سؤال عن الأسعار" }), null);
});

test("lookalikes from throwaway domains, underscored Meta names, cut-off subjects and Arabic codes get no reply draft", () => {
	assert.equal(senderTrust({ sender: "support@policy-desk.site", senderName: "Ads Guidelines", subject: "WiserChat: Your Account Is In Violation of Copyright Policy." }), "suspected_phishing");
	assert.equal(senderTrust({ sender: "x@school.example", senderName: "Meta_business_alert", subject: "Great news! Your profile is approved" }), "suspected_phishing");
	assert.equal(senderTrust({ sender: "g@gmail.com", senderName: "Northgate Legal Partners", subject: "مستند قانوني سري إشعار بخصوص استخدام مواد محمية بحقوق الملكي" }), "suspected_phishing");
	assert.equal(isMachineMail({ sender: "contact@wiserchat.ai", subject: "كود تسجيل دخولك إلى وايزرتشات: 774829" }), true);
});


test("service invites and sign-in codes never get a Needs Reply label", () => {
	for (const mail of [
		{ sender: "identity@apple.com", subject: "Apple Account verification code" },
		{ sender: "member@posthog.com", subject: "Your PostHog sign-in code" },
		{ sender: "sales@whispyrai.com", subject: "You have been invited!" },
		// Real mail: Apple sends from a subdomain, PostHog's invite opens with an emoji.
		{ sender: "appleid@id.apple.com", subject: "Verify your Apple Account email address." },
		{ sender: "team@posthog.com", subject: "📮 Invite: Join our early access group!" },
	]) {
		assert.equal(isMachineMail(mail), true);
		assert.equal(rulePeopleLabel({ ...mail, body: "Could you verify your account?" }, false), null);
	}
});

test("test mail, verify prompts, outreach and backend alerts never request a reply", () => {
	for (const [sender, subject] of [
		["person@example.org", "Are you receiving this?"],
		["person@example.org", "Re: Test"],
		["account@apple.com", "Verify your email"],
		["person@example.org", "whispyr-crm-backend log review"],
	]) {
		assert.equal(rulePeopleLabel({ sender: sender!, subject: subject!, body: "Can you reply?" }, false), null);
	}
});

test("numbered test mail, onboarding welcomes, prefixed no-reply senders and suspension threats from throwaway domains get no reply draft", () => {
	assert.equal(isMachineMail({ sender: "person@gmail.com", subject: "Test 1" }), true);
	assert.equal(isMachineMail({ sender: "person@gmail.com", subject: "Testing" }), true);
	assert.equal(isMachineMail({ sender: "person@gmail.com", subject: "Test results for the Q3 campaign" }), false);
	assert.equal(isMachineMail({ sender: "welcome@vendor.example", subject: "Welcome to Vendor" }), true);
	assert.equal(isMachineMail({ sender: "firebase-noreply@google.com", subject: "Trending stability issues" }), true);
	assert.equal(senderTrust({ sender: "x.y@school.edu.mx", senderName: "noreply-content-validation.business-fb.com",
		subject: "Repeated policy violations by your ad account were confirmed; the account and page will be suspended within 48 hours." }), "suspected_phishing");
	assert.equal(senderTrust({ sender: "ops@vendor.example", subject: "Your account will be suspended unless the invoice is paid" }), null);
});

test("an incoming lookalike goes straight to Junk and an ordinary reply stays in Inbox", () => {
	const mail = { sender: "support@unrelated.example", senderName: "Meta for Business", subject: "Your WhatsApp Business account is restricted" };
	assert.equal(arrivesAsJunk(mail), true);
	assert.equal(arrivesAsJunk({ sender: "nadia@example.com", subject: "Re: Project details" }), false);
});

test("mail whose From domain fails DMARC at the perimeter goes to Junk; a pass or another domain's failure does not", () => {
	const auth = (value: string) => JSON.stringify([perimeter, { key: "authentication-results", value: `mx.cloudflare.net; ${value}` }]);
	const mail = { sender: "J Smith <j.smith@gmail.com>", subject: "A private offer for you" };
	assert.equal(arrivesAsJunk({ ...mail, rawHeaders: auth("spf=softfail smtp.mailfrom=bulk-relay.example; dmarc=fail header.from=gmail.com") }), true);
	assert.equal(senderTrust({ ...mail, rawHeaders: auth("dmarc=fail header.from=gmail.com") }), "suspected_phishing");
	assert.equal(arrivesAsJunk({ ...mail, rawHeaders: auth("dmarc=pass header.from=gmail.com") }), false);
	assert.equal(arrivesAsJunk({ ...mail, rawHeaders: auth("dmarc=fail header.from=other.example") }), false);
	assert.equal(arrivesAsJunk({ ...mail, rawHeaders: JSON.stringify([{ key: "authentication-results", value: "relay.example; dmarc=fail header.from=gmail.com" }]) }), false);
});

test("the sender identity uses a stated affiliation or a known company and avoids URLs or domain fragments", () => {
	assert.equal(classifyMessage({ sender: "news@mail.grafana.com", subject: "Re: Demo" }).company, "Grafana Labs");
	assert.equal(classifyMessage({
		sender: "julia@unmapped.example", senderName: "Julia | www.linkedin.com/company/brightdesk",
		subject: "Customer support partnership", body: "Hi there, I am reaching out from Brightdesk. We help support teams.",
	}).company, "Brightdesk");
	assert.equal(classifyMessage({ sender: "person@unmapped-properties.example", subject: "Question" }).company, null);
});
