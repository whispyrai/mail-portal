/**
 * Mail about an account the person depends on, read from the subject every such notice leads with. Urgent: the account
 * is disabled or suspended, a payment failed, or someone signed in or changed its password. Asking for action: a balance
 * running low, a card about to expire, a deadline. The Inbox ranks urgent notices first.
 */
const URGENT = new RegExp([
	String.raw`\b(?:account|page|business(?: portfolio)?|ad account|subscription|service|sending)\b.{0,60}\b(?:has been|was|is|got)\s+(?:disabled|suspended|restricted|locked|deactivated|terminated|banned|closed)\b`,
	String.raw`\bpayment\b.{0,40}\b(?:fail(?:ed|ure)?|declined|unsuccessful|past due|overdue)\b|\b(?:failed|declined|unsuccessful) payment\b`,
	String.raw`\bcard (?:was |has been )?declined\b`,
	String.raw`\bsecurity alert\b|\bnew (?:sign[- ]?in|login|device)\b|\b(?:unusual|suspicious) (?:sign[- ]?in|login|activity)\b|\bpassword (?:was |has been )?(?:changed|reset)\b`,
	String.raw`تم (?:تعطيل|تقييد|إيقاف) (?:حسابك|صفحتك|حساب)|فشل(?:ت)? (?:عملية )?الدفع|تنبيه أمني`,
].join("|"), "iu");

const ACTION = /\baction required\b|\b(?:low|insufficient) (?:balance|credit|funds)\b|\b(?:balance|credits?) (?:is|are) (?:low|running low|exhausted)\b|\bcard (?:expir(?:ed|es|ing))\b|\b(?:account|service|subscription) (?:will be )?(?:suspended|paused|deactivated)\b|\bfinal notice\b/i;

export type AccountNotice = "urgent" | "action" | null;

const BILLING = /\b(?:receipts?|invoices?|payments?|paid|charged|refund(?:ed)?|billing|subscriptions?|renew(?:s|al|ed)?)\b|(?:إيصال|فاتورة)/iu;
const SECURITY = /\b(?:verification code|verify (?:your )?(?:email|account|login|identity|sign[- ]?in)|(?:sign[- ]?in|login|log[- ]?in) (?:code|link|attempt)|sign[- ]?in to|password|two[- ]factor|2fa|security alert|(?:new|trusted) (?:sign[- ]?in|login|device)|unusual (?:sign[- ]?in|login|activity))\b|(?:تنبيه أمني|تسجيل (?:ال)?دخول|رمز التحقق)/iu;
const ACCOUNT = /\baccount (?:id|email|verified|created)\b/iu;
const REPLY = /^\s*(?:re|fwd?)\s*:/i;

/**
 * Mail about an account itself: a notice above, or its billing (receipts, payments, subscriptions) or security (sign-ins,
 * codes, passwords). A reply is a conversation about it, not the notice.
 */
export function accountMail(subject: string | null | undefined): boolean {
	const text = subject ?? "";
	return !REPLY.test(text) && (accountNotice(text) !== null || BILLING.test(text) || SECURITY.test(text) || ACCOUNT.test(text));
}

export function accountNotice(subject: string | null | undefined): AccountNotice {
	const text = subject ?? "";
	return URGENT.test(text) ? "urgent" : ACTION.test(text) ? "action" : null;
}
