import { Folders } from "../../../shared/folders.ts";
import { accountMail } from "../../../shared/account-notice.ts";

type SignalMail = { body?: string; sender: string; senderName?: string; subject: string; rawHeaders?: string | null };
type Header = { key: string; value: string };

export function readMessageHeaders(value: string | null | undefined): Header[] {
	try {
		const headers: unknown = JSON.parse(value ?? "[]");
		return Array.isArray(headers) ? headers.filter((entry): entry is Header =>
			typeof entry?.key === "string" && typeof entry?.value === "string") : [];
	} catch { return []; }
}

const MACHINE_SENDER = /^[^@]*[._+-](?:no[._-]?reply|do[._-]?not[._-]?reply)\b[^@]*@|^(?:no[._-]?reply|do[._-]?not[._-]?reply|notifications?|notify|newsletters?|alerts?|mailer-daemon|postmaster|bounce|testflight|system|automation|receipts?|billing|welcome|grafana|upcoming[._-]invoice|failed[._-]payments)[+._-]?[^@]*@|@(?:accounts\.google\.com|facebookmail\.com|testflight\.apple\.com|workos-mail\.com|healthchecks\.io)$/i;
const MACHINE_SUBJECT = /^(?:(?:re:\s*)?rate your (?:conversation|experience)\b|automatic reply\b|auto(?:matic)?[- ]?response\b|out of (?:the )?office\b|undeliver(?:able|ed)\b|delivery (?:status notification|failure)\b|mail delivery failed\b|your (?:sign[ -]?in|login|verification|security|one-time) code\b|sign in to\b|log in to\b|Verify your email\b|(?:sign[ -]?in|verification) code\b|payment receipt\b|receipt (?:for|from)\b|your\b.{0,45}\breceipt\b|testflight\b)/i;
const ACCESS_CODE = /\b(?:verification|confirmation|security|login|sign[ -]?in|one[ -]time) (?:code|passcode|pin)\b|\bverify (?:your )?(?:[\p{L}-]+ ){0,2}(?:email|account)\b/iu;
const SERVICE_INVITE = /^[^\p{L}]*(?:you(?:'ve| have) been invited[!. ]*|you're invited to join|invitation to join|invite:)/iu;
const SERVICE_VERIFICATION = /^(?:verify|confirm) (?:your )?(?:apple|posthog|email|account|sign[ -]?in)\b/i;
const SERVICE_SENDER = /[@.](?:whispyrcrm\.com|whispyrai\.com|posthog\.com|apple\.com|cityscapeglobal\.com)$/i;
const ARABIC_CODE = /(?:كود|رمز) (?:تسجيل|التحقق|الدخول|التأكيد).{0,40}\d{4,8}/u;
const ENGINEERING_SUBJECT = /(?:\b(?:log (?:review|report|digest)|backend alert|server error|automated reminder|deployment report)\b|\bwhispyr-crm-(?:backend|frontend)\b)/i;
const ROUTING_TEST = /^(?:(?:re|fwd?):\s*)*(?:(?:inbound|outbound|email|mail|threading|routing|delivery) )+test(?: [\p{L}\p{N}]+){0,3}[.!]?$/iu;
const INTERNAL_TEST = /^(?:(?:re|fwd?):\s*)*(?:test(?:ing)?(?: e-?mail| message)?(?: \d{1,3})?[!.]?|are you receiving this\??)$/iu;
const ACCESS_NOTICE = /^(?:your .{1,100} access is ready|you(?:['’]re| are) on the list for .{1,100}|your registration is confirmed)(?:\s*[|–—].*)?[.!]?$/iu;
const BROADCAST_CUE = /\bunsubscribe\b|\bget your api key\b|\bcheck[ -]in\b.{0,30}\bqr code\b|\buse this qr code\b/iu;

const COLD_SALES = /\b(?:quick demo|book (?:a|your) (?:call|demo)|schedule a (?:call|demo)|(?:would|are) you (?:open|interested) (?:to|in))\b[\s\S]{0,800}\b(?:unsubscribe|opt out|not relevant)\b/i;
const APP_REMINDER = /^don['’]t forget\b/i;

function metaDomain(domain: string) {
	return /(?:^|\.)(?:facebookmail\.com|facebook\.com|meta\.com|metamail\.com|whatsapp\.com|whatsapp\.net)$/.test(domain);
}

export const FREE_MAIL = /^(?:gmail|googlemail|outlook|hotmail|live|yahoo|icloud|proton(?:mail)?)\.(?:com|me)$/;
const THROWAWAY_DOMAIN = /\.(?:site|sbs|win|xyz|top|click|online|icu|cfd|lat|shop|buzz)$|\.edu\.[a-z]{2}$/;
const LEGAL_NOTICE = /(?:الملكية الفكرية|حقوق (?:الملكي|النشر|الطبع)|إشعار قانوني|\bviolat(?:ion|es|ed)\b.{0,40}\bpolic|\bpolic(?:y|ies) violations?\b|\bcopyright\b|intellectual property|\bdmca\b|trademark infringement)/iu;
const ACCOUNT_ALERT = /(?:التحقق من أمان الحساب|رفع القيود عن صفحة الإعلانات|توثيق.{0,40}صفحتك|account (?:security|suspension|restriction)|page (?:will be )?(?:deleted|unpublished|restricted)|\b(?:account|page)\b.{0,60}\bwill be (?:suspended|disabled|deleted|restricted)\b)/iu;
const POLICY_NOTICE = /^(?:(?:re|fwd?):\s*)*(?:(?:your |the )?(?:(?:meta|facebook|whatsapp)(?: business)? |(?:ad|business) )?(?:account|page|business portfolio|ad account)\b.{0,65}\b(?:has been (?:disabled|restricted|suspended)|is (?:disabled|restricted|suspended|violating (?:our |a )?policy)|(?:will be|was) (?:disabled|restricted|suspended)|violated (?:our |a )?policy)|(?:policy violation|violation notice)\b.{0,65}\b(?:your|account|page)\b)|(?:تم (?:تعطيل|تقييد|إيقاف) (?:حسابك|صفحتك|حساب (?:واتساب|الإعلانات))|(?:حسابك|صفحتك).{0,55}(?:ينتهك|تنتهك|مخالفة) (?:سياس|معايير))/iu;

// A legal or account notice from free mail, or signed as a firm the sending domain does not belong to.
function impersonatesNotice(mail: SignalMail, domain: string) {
	if (FREE_MAIL.test(domain) || THROWAWAY_DOMAIN.test(domain)) return LEGAL_NOTICE.test(mail.subject) || ACCOUNT_ALERT.test(mail.subject);
	const firm = /^([a-z]{4,})\b.*\b(?:law|legal|llp|attorneys?|solicitors?)\b/i.exec(mail.senderName?.trim() ?? "")?.[1]?.toLowerCase();
	return !!firm && LEGAL_NOTICE.test(mail.subject) && !domain.includes(firm);
}

/** Our MX found the From domain's own DMARC check failing: the mail was not sent by the address it shows. */
function forgedSender(mail: SignalMail, domain: string) {
	const auth = readMessageHeaders(mail.rawHeaders).find(({ key, value }) =>
		key.toLowerCase() === "authentication-results" && /^mx\.cloudflare\.net\s*;/i.test(value))?.value.toLowerCase() ?? "";
	return auth.split(";").some((part) => /^\s*dmarc=fail\b/.test(part) && /\bheader\.from=([^\s;]+)/.exec(part)?.[1] === domain);
}

export function senderTrust(mail: SignalMail): "verified_meta" | "suspected_phishing" | null {
	const address = /<([^<>]+)>\s*$/.exec(mail.sender)?.[1] ?? mail.sender;
	const domain = address.split("@").at(-1)?.toLowerCase().trim() ?? "";
	const isMetaDomain = metaDomain;
	const subject = mail.subject;
	const claimsMeta = isMetaDomain(domain)
		|| /^(?:no[._-]?reply[\s._-]*)?(?:meta|facebook|whatsapp)(?![a-z]|verse)/i.test(mail.senderName?.trim() ?? "")
		|| /^(?:no[._-]?reply[\s._-]*)(?:metaupdate|metaalerts?|facebook|whatsapp)/i.test(mail.senderName?.trim() ?? "")
		|| /(?:facebook|whatsapp|^meta[-.])/i.test(domain)
		|| /(?:ميتا|فيسبوك|فيس بوك|واتساب).{0,80}(?:صفحت|حساب|شارة|التحقق|انتهاك|الحذف)|(?:صفحت|حساب|شارة|التحقق|انتهاك|الحذف).{0,80}(?:ميتا|فيسبوك|فيس بوك|واتساب)|شارة (?:التحقق|الصفحة الموثقة)|العلامة الزرقاء/u.test(subject)
		|| /^(?:facebook|meta|whatsapp) (?:business )?notification\s*:/i.test(subject)
		|| /\b(?:activate|protect|claim|verify)\b.{0,90}\b(?:meta verified|blue badge|facebook (?:page|business)|whatsapp business)\b/i.test(subject)
		|| /^(?:your (?:meta|facebook|whatsapp)\b.+(?:disabled|restricted|verification|policy)|review update for your (?:meta|facebook|whatsapp)\b|(?:meta|facebook|whatsapp)(?:['’]s)?\b.{0,60}\b(?:policy violation|blue badge|account restriction)|(?:automated confirmation|action required)\b.{0,60}\b(?:meta|facebook|whatsapp)\b)/i.test(subject);
	if (!claimsMeta) return impersonatesNotice(mail, domain) || forgedSender(mail, domain) ? "suspected_phishing" : null;
	if (!isMetaDomain(domain)) return "suspected_phishing";
	const headers = readMessageHeaders(mail.rawHeaders);
	const ingress = headers.findIndex(({ key }) => key.toLowerCase() === "received");
	if (ingress < 0 || !/\bby cloudflare-email\.net(?:\s|;|$)/i.test(headers[ingress]!.value)) return "suspected_phishing";
	const border = headers.findIndex(({ key }, i) => i > ingress && key.toLowerCase() === "received");
	const perimeter = headers.slice(ingress + 1, border < 0 ? undefined : border);
	const auth = perimeter.find(({ key, value }) =>
		key.toLowerCase() === "authentication-results" && /^mx\.cloudflare\.net\s*;/i.test(value))?.value.toLowerCase() ?? "";
	const aligned = (value: string | undefined) => !!value && isMetaDomain(value);
	const passed = (method: string, property: string, sameDomain = false) => auth.split(";").some((part) =>
		new RegExp(`^\\s*${method}=pass\\b`).test(part) &&
		(sameDomain
			? new RegExp(`\\b${property}=([^\\s;]+)`).exec(part)?.[1] === domain
			: aligned(new RegExp(`\\b${property}=([^\\s;]+)`).exec(part)?.[1]?.split("@").at(-1))));
	const spf = passed("spf", "smtp\\.mailfrom") || perimeter.some(({ key, value }) =>
		key.toLowerCase() === "received-spf" && /^pass \(mx\.cloudflare\.net:/i.test(value)
			&& aligned(/domain of [^@\s]*@([\w.-]+)/i.exec(value)?.[1]?.toLowerCase()));
	return passed("dkim", "header\\.[di]") && passed("dmarc", "header\\.from", true) && spf
		? "verified_meta" : "suspected_phishing";
}

export function isMachineMail(mail: SignalMail): boolean {
	const address = /^(.*?)<([^<>]+)>\s*$/.exec(mail.sender);
	const sender = (address?.[2] ?? mail.sender).trim();
	const senderName = (mail.senderName || address?.[1])?.trim().replace(/^"(.*)"$/, "$1");
	const whispyrNotification = sender.toLowerCase() === "hello@whispyrai.com" && senderName?.toLowerCase() === "whispyr ai";
	if (MACHINE_SENDER.test(sender) || MACHINE_SUBJECT.test(mail.subject) || ENGINEERING_SUBJECT.test(mail.subject)
		|| INTERNAL_TEST.test(mail.subject.trim()) || ROUTING_TEST.test(mail.subject.trim()) ||
		(ACCESS_NOTICE.test(mail.subject.trim()) && BROADCAST_CUE.test(mail.body ?? "")) || /(?:^|[.@])insightscout\.co$/i.test(sender) || ARABIC_CODE.test(mail.subject) ||
		ACCESS_CODE.test(mail.subject) || (SERVICE_SENDER.test(sender) && (SERVICE_INVITE.test(mail.subject) || SERVICE_VERIFICATION.test(mail.subject))) ||
		whispyrNotification || (APP_REMINDER.test(mail.subject) && /@(?:whispyrcrm|whispyrai)\.com$/i.test(sender)) ||
		senderTrust(mail) !== null) return true;
	return readMessageHeaders(mail.rawHeaders).some(({ key, value }) => {
		switch (key.toLowerCase()) {
			case "list-id": case "list-unsubscribe": return true;
			case "precedence": return /^(?:list|bulk|junk)$/i.test(value.trim());
			case "auto-submitted": return /^auto-/i.test(value);
			default: return false;
		}
	});
}

export const REQUEST = /[?؟]|\b(?:could you|can you|would you|please (?:send|confirm|share|let me know|reply|provide)|let me know|looking for)\b|(?:ممكن|محتاج|عايز|أبغى|ارجو|يرجى)/iu;
export function rulePeopleLabel(mail: SignalMail & { body: string }, outgoing: boolean) {
	const text = `${mail.subject}\n${mail.body}`;
	if (isMachineMail(mail) || /^(?:(?:legal|copyright|privacy) notice|إشعار (?:قانوني|حقوق)|إنذار قانوني)/iu.test(mail.subject)) return null;
	if (!outgoing && COLD_SALES.test(text)) return null;
	if (outgoing) return "waiting";
	if (REQUEST.test(mail.body) && !BROADCAST_CUE.test(mail.body)) return "needs_reply";
	if (/^(?:thanks|thank you|got it|received|noted|تمام|شكرا|شكراً|تسلم)[!.،\s]*$/iu.test(mail.body.trim()) ||
		/^(?:fyi|for your information)\b/i.test(mail.body)) return "fyi";
	return undefined;
}

export const EXPLICIT_OWED = /\b(?:I|we) owe you (?!nothing\b|an apology\b|a debt\b)([^.?!\n;]{5,160})/iu;

/** A Brief earns its place only on a conversation that takes longer to read than the Brief: never a two-line email or a test. */
export function qualifiesForBrief(messages: Array<SignalMail & { body: string }>) {
	const people = messages.filter((mail) => !isMachineMail(mail));
	return !messages.some((mail) => senderTrust(mail) === "suspected_phishing") && people.length > 0 &&
		(people.some(({ body }) => EXPLICIT_OWED.test(body)) || people.length >= 4 || people.reduce((length, mail) => length + mail.body.trim().length, 0) >= 600);
}


/** Our MX found the mail signed for the From domain: DMARC passed on it, or a DKIM signature aligned with it passed. */
export function senderVerified(sender: string, rawHeaders: string | null) {
	const domain = (/<([^<>]+)>\s*$/.exec(sender)?.[1] ?? sender).split("@").at(-1)?.trim().toLowerCase() ?? "";
	const auth = readMessageHeaders(rawHeaders).find(({ key, value }) => key.toLowerCase() === "authentication-results" && /^(?:i=\d+;\s*)?mx\.cloudflare\.net\s*;/i.test(value))?.value.toLowerCase() ?? "";
	const parts = auth.split(";").map((part) => part.trim());
	const aligned = (signer?: string) => Boolean(signer) && (signer === domain || signer!.endsWith(`.${domain}`) || domain.endsWith(`.${signer}`));
	return Boolean(domain) && (parts.some((part) => part.startsWith("dmarc=pass") && /\bheader\.from=([^\s;]+)/.exec(part)?.[1] === domain)
		|| parts.some((part) => part.startsWith("dkim=pass") && aligned(/\bheader\.d=([^\s;]+)/.exec(part)?.[1])));
}

export function listSenderTrust(
	row: { folder_id?: string | null; sender?: string | null; sender_name?: string | null; subject?: string | null },
	rawHeaders?: string | null,
) {
	if (row.folder_id === Folders.SENT || row.folder_id === Folders.DRAFT || row.folder_id === Folders.OUTBOX) return null;
	const subject = row.subject ?? "";
	const trust = senderTrust({ sender: row.sender ?? "", senderName: row.sender_name ?? undefined, subject, rawHeaders });
	// In Junk every row says why it is there: impersonation, or reported (spam, by hand or by Block).
	if (row.folder_id === Folders.JUNK) return trust === "suspected_phishing" ? trust : "reported";
	// Any other sender is verified where who sent it is the question, on its account, billing and security mail, once
	// signed for its own domain. Its marketing earns no badge.
	if (trust === null) return accountMail(subject) && senderVerified(row.sender ?? "", rawHeaders ?? null) ? "verified" : null;
	if (trust !== "verified_meta") return trust;
	// Meta's own notices (account, review, billing, policy) come from its notification system, which names each one in
	// X-Facebook-Notify. Its marketing comes from elsewhere and earns no badge.
	if (!readMessageHeaders(rawHeaders).some(({ key }) => key.toLowerCase() === "x-facebook-notify")) return null;
	return POLICY_NOTICE.test(subject) ? "verified_meta_policy" : trust;
}

export function incomingFolder(folderId: string, mail: SignalMail): string {
	return folderId === Folders.INBOX && senderTrust(mail) === "suspected_phishing"
		? Folders.JUNK
		: folderId;
}
