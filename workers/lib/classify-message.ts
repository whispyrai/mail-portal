import type { MessageClassification, MessageKind } from "../../shared/message-classification.ts";
import { REQUEST } from "./conversation-evidence.ts";
import { FREE_MAIL, senderIdentity } from "./sender-identity.ts";

export type ClassificationInput = { body?: string; sender: string; senderName?: string; subject: string; rawHeaders?: string | null };
type Header = { key: string; value: string };

function readMessageHeaders(value: string | null | undefined): Header[] {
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

const OUTREACH = /\b(?:sponsor(?:ship)?|exhibit(?:ion|ing)?|book (?:a|your) (?:call|demo)|(?:schedule|quick) (?:a )?(?:call|demo)|(?:we|our team) (?:offer|provide|specialize in)|we help (?:companies|teams|brands))\b|(?:فرص الرعاية|فرصة شراكة|نقدم خدمات)/iu;
const COLD_SALES = /\b(?:quick demo|book (?:a|your) (?:call|demo)|schedule a (?:call|demo)|(?:would|are) you (?:open|interested) (?:to|in))\b[\s\S]{0,800}\b(?:unsubscribe|opt out|not relevant)\b/i;
const APP_REMINDER = /^don['’]t forget\b/i;

function metaDomain(domain: string) {
	return /(?:^|\.)(?:facebookmail\.com|facebook\.com|meta\.com|metamail\.com|whatsapp\.com|whatsapp\.net)$/.test(domain);
}

const THROWAWAY_DOMAIN = /\.(?:site|sbs|win|xyz|top|click|online|icu|cfd|lat|shop|buzz)$|\.edu\.[a-z]{2}$/;
const LEGAL_NOTICE = /(?:الملكية الفكرية|حقوق (?:الملكي|النشر|الطبع)|إشعار قانوني|\bviolat(?:ion|es|ed)\b.{0,40}\bpolic|\bpolic(?:y|ies) violations?\b|\bcopyright\b|intellectual property|\bdmca\b|trademark infringement)/iu;
const ACCOUNT_ALERT = /(?:التحقق من أمان الحساب|رفع القيود عن صفحة الإعلانات|توثيق.{0,40}صفحتك|account (?:security|suspension|restriction)|page (?:will be )?(?:deleted|unpublished|restricted)|\b(?:account|page)\b.{0,60}\bwill be (?:suspended|disabled|deleted|restricted)\b)/iu;
const POLICY_NOTICE = /^(?:(?:re|fwd?):\s*)*(?:(?:your |the )?(?:(?:meta|facebook|whatsapp)(?: business)? |(?:ad|business) )?(?:account|page|business portfolio|ad account)\b.{0,65}\b(?:has been (?:disabled|restricted|suspended)|is (?:disabled|restricted|suspended|violating (?:our |a )?policy)|(?:will be|was) (?:disabled|restricted|suspended)|violated (?:our |a )?policy)|(?:policy violation|violation notice)\b.{0,65}\b(?:your|account|page)\b)|(?:تم (?:تعطيل|تقييد|إيقاف) (?:حسابك|صفحتك|حساب (?:واتساب|الإعلانات))|(?:حسابك|صفحتك).{0,55}(?:ينتهك|تنتهك|مخالفة) (?:سياس|معايير))/iu;

// A legal or account notice from free mail, or signed as a firm the sending domain does not belong to.
function impersonatesNotice(mail: ClassificationInput, domain: string) {
	if (FREE_MAIL.test(domain) || THROWAWAY_DOMAIN.test(domain)) return LEGAL_NOTICE.test(mail.subject) || ACCOUNT_ALERT.test(mail.subject);
	const firm = /^([a-z]{4,})\b.*\b(?:law|legal|llp|attorneys?|solicitors?)\b/i.exec(mail.senderName?.trim() ?? "")?.[1]?.toLowerCase();
	return !!firm && LEGAL_NOTICE.test(mail.subject) && !domain.includes(firm);
}

const ACCOUNT_BRANDS = [
	{ name: /^paypal\b/i, domains: ["paypal.com"] },
	{ name: /^(?:microsoft|outlook)\b/i, domains: ["microsoft.com", "microsoftonline.com", "office.com", "outlook.com", "live.com", "microsoftsupport.com"] },
	{ name: /^(?:apple|icloud)\b/i, domains: ["apple.com", "icloud.com"] },
	{ name: /^google\b/i, domains: ["google.com", "googlemail.com", "google.co.uk"] },
] as const;

function impersonatesAccountBrand(name: string | undefined, domain: string, subject: string) {
	if (!name || !noticeOf(subject)) return false;
	const brand = ACCOUNT_BRANDS.find(({ name: claimed }) => claimed.test(name));
	return !!brand && !brand.domains.some((official) => domain === official || domain.endsWith("." + official));
}

function trustedPerimeter(headers: Header[]): Header[] {
	const ingress = headers.findIndex(({ key }) => key.toLowerCase() === "received");
	if (ingress < 0 || !/\bby cloudflare-email\.net(?:\s|;|$)/i.test(headers[ingress]!.value)) return [];
	const border = headers.findIndex(({ key }, i) => i > ingress && key.toLowerCase() === "received");
	return headers.slice(ingress + 1, border < 0 ? undefined : border);
}

function authentication(parts: string[], domain: string) {
	const aligned = (signer: string | undefined) => !!signer &&
		(signer === domain || signer.endsWith("." + domain) || domain.endsWith("." + signer));
	const dmarc = parts.find((part) => /^dmarc=/.test(part) && /\bheader\.from=([^\s;]+)/.exec(part)?.[1] === domain);
	const dkim = parts.some((part) => /^dkim=pass\b/.test(part) && aligned(/\bheader\.[di]=([^\s;]+)/.exec(part)?.[1]?.split("@").at(-1)));
	return { authenticated: Boolean(dmarc?.startsWith("dmarc=pass") || dkim), failed: Boolean(dmarc?.startsWith("dmarc=fail")) };
}

function metaTrust(mail: ClassificationInput, domain: string, perimeter: Header[], parts: string[]) {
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
	if (!claimsMeta) return null;
	if (!isMetaDomain(domain)) return "lookalike";
	const aligned = (value: string | undefined) => !!value && isMetaDomain(value);
	const passed = (method: string, property: string, sameDomain = false) => parts.some((part) =>
		new RegExp(`^\\s*${method}=pass\\b`).test(part) &&
		(sameDomain
			? new RegExp(`\\b${property}=([^\\s;]+)`).exec(part)?.[1] === domain
			: aligned(new RegExp(`\\b${property}=([^\\s;]+)`).exec(part)?.[1]?.split("@").at(-1))));
	const spf = passed("spf", "smtp\\.mailfrom") || perimeter.some(({ key, value }) =>
		key.toLowerCase() === "received-spf" && /^pass \(mx\.cloudflare\.net:/i.test(value)
			&& aligned(/domain of [^@\s]*@([\w.-]+)/i.exec(value)?.[1]?.toLowerCase()));
	return passed("dkim", "header\\.[di]") && passed("dmarc", "header\\.from", true) && spf
		? "authenticated" : "lookalike";
}

const BOUNCE = /^(?:undeliver(?:able|ed)|delivery status notification|mail delivery failed|delivery (?:failure|incomplete)|address not found)/i;
const AUTO_REPLY = /^(?:(?:re:\s*)?(?:automatic|automated|auto[- ]?)\s*(?:reply|response)|(?:re:\s*)?out of (?:the )?office)\b/i;
const RECEIPT = /\breceipt\b|(?:إيصال الدفع)/iu;

function messageKind(mail: ClassificationInput, sender: string, headers: Map<string, string>, feedback: boolean): MessageKind {
	const autoSubmitted = headers.get("auto-submitted");
	const precedence = headers.get("precedence");
	const contentType = headers.get("content-type") ?? "";
	if (BOUNCE.test(mail.subject) || /^(?:postmaster|mailer-daemon)@/i.test(sender) ||
		/report-type\s*=\s*"?delivery-status/i.test(contentType)) return "bounce";
	if (AUTO_REPLY.test(mail.subject) || autoSubmitted === "auto-replied" || /^(?:auto_reply|auto-reply)$/.test(precedence ?? "") ||
		["x-autoreply", "x-autorespond", "x-autoresponse", "x-auto-response"].some((key) => headers.has(key))) return "auto-reply";
	if (!/^\s*(?:re|fwd?)\s*:/i.test(mail.subject) && RECEIPT.test(mail.subject) &&
		(MACHINE_SENDER.test(sender) || headers.has("list-id") || /^payment receipt|^receipt (?:for|from)|^your\b/i.test(mail.subject))) return "receipt";
	if (headers.has("list-id") || (headers.has("list-unsubscribe") && !noticeOf(mail.subject)) || /^(?:list|bulk)$/.test(precedence ?? "") ||
		COLD_SALES.test(`${mail.subject}\n${mail.body ?? ""}`)) return "newsletter";
	const replyTo = headers.get("reply-to")?.match(/[^\s<>]+@[^\s<>]+/)?.[0] ?? "";
	const whispyrNotification = sender === "hello@whispyrai.com" && mail.senderName?.toLowerCase() === "whispyr ai";
	if (!sender.includes("@") || MACHINE_SENDER.test(sender) || MACHINE_SENDER.test(replyTo) || MACHINE_SUBJECT.test(mail.subject) ||
		ENGINEERING_SUBJECT.test(mail.subject) || INTERNAL_TEST.test(mail.subject.trim()) || ROUTING_TEST.test(mail.subject.trim()) ||
		(ACCESS_NOTICE.test(mail.subject.trim()) && BROADCAST_CUE.test(mail.body ?? "")) ||
		ARABIC_CODE.test(mail.subject) || ACCESS_CODE.test(mail.subject) ||
		(SERVICE_SENDER.test(sender) && (SERVICE_INVITE.test(mail.subject) || SERVICE_VERIFICATION.test(mail.subject))) ||
		whispyrNotification || (APP_REMINDER.test(mail.subject) && /@(?:whispyrcrm|whispyrai)\.com$/i.test(sender)) ||
		(autoSubmitted && autoSubmitted !== "no") || precedence === "junk" ||
		headers.has("x-google-calendar-notification") || contentType.includes("text/calendar") ||
		/^your (?:max|pro|plus|team)\b.{0,50}\bplan is now\b/i.test(mail.subject) ||
		feedback) return "notification";
	return "person";
}

/** A message that only acknowledges: every word thanks, agrees or confirms receipt, so nothing is asked and nothing is owed. */
const ACKNOWLEDGEMENT = /^(?:(?:thanks?|thank|you|to|so|very|much|many|again|a lot|got it|received|noted|great|perfect|ok(?:ay)?|sure|appreciated|cheers|تمام|شكرا|شكراً|شكرًا|تسلم|جزيلا|جزيلاً|كتير|ليك|لك|ميرسي)[\s!.,،]*)+$/iu;
const SIGN_OFF = /^(?:best(?: regards| wishes)?|(?:kind|warm|warmest) regards|regards|cheers|sincerely|(?:many )?thanks(?: again)?|thank you|مع (?:أطيب|خالص) التحيات|تحياتي|مع التحية)[\s,،!.]*$/iu;
const GREETING = /^(?:hi|hello|hey|dear|good (?:morning|afternoon|evening)|أهلا[ًً]?|مرحبا[ًً]?|السلام عليكم|صباح الخير|مساء الخير)(?: [\p{L}\p{M}'’.-]+){0,3}[\s,،!]*$/iu;
const CLOSING = new RegExp(`^(?:${[
	"(?:ok(?:ay)?|great|perfect|sure|noted|got it|will do|sounds (?:good|great)|that works(?: for (?:me|us))?|confirmed|no problem|my pleasure|any ?time|glad to help|happy to help|you(?:'|’)?re (?:very |most )?welcome|you are (?:very |most )?welcome|(?:many )?thanks|thank you)(?: (?:so|very) much| a lot| again)?(?: for .{1,60})?",
	"see you(?: .{1,30})?",
	"talk (?:soon|then|to you (?:then|soon|tomorrow|on .{1,30}))",
	"looking forward to (?:it|(?:our|the) (?:call|meeting|chat).{0,40}|(?:seeing|meeting|speaking (?:with|to)) you.{0,40})",
	"(?:the |our )?(?:call|meeting) (?:is )?(?:confirmed|booked|set).{0,40}",
	"(?:i|we)(?:'|’)?ll (?:see|call|talk to) you (?:then|tomorrow|soon|on .{1,30}|at .{1,30})",
	"have a (?:great|good|nice|lovely) (?:day|weekend|week|evening)",
	"(?:i |we )?(?:really |truly )?appreciate (?:it|that|your (?:help|time|support))",
	"(?:شكرا[ًً]?|متشكر(?:ين)?|ألف شكر|العفو|عفوا[ًً]?|تمام|اتفقنا|تم التأكيد|ماشي|أكيد|نشوفك|نتكلم (?:بكرة|بعدين|قريب)|بالتوفيق|يومك سعيد|في انتظار (?:المكالمة|الاجتماع|المقابلة)).{0,40}",
].join("|")})$`, "iu");

/**
 * Our message closes the exchange: past its greeting and before its sign-off it only thanks, welcomes or confirms
 * ("Thanks, see you Tuesday."), so it waits on nobody. A message that sends something or asks waits on them.
 */
export function closesExchange(body: string) {
	const lines = body.split("\n").map((line) => line.trim()).filter(Boolean);
	const start = GREETING.test(lines[0] ?? "") ? 1 : 0;
	const end = lines.findIndex((line, index) => index >= start && SIGN_OFF.test(line));
	const signed = end < 0 && lines.length > start + 1 && /^\p{Lu}[\p{L}'’.-]*(?: \p{Lu}[\p{L}'’.-]*){0,2}$/u.test(lines.at(-1)!);
	const words = lines.slice(start, end >= 0 ? end : signed ? -1 : undefined).join("\n");
	return words.length <= 400 && !REQUEST.test(words) &&
		words.split(/[.!؟\n,،]+|\s[—–-]\s/u).map((part) => part.trim()).filter(Boolean).every((part) => CLOSING.test(part));
}

function deterministicLabel(body: string, subject: string, outgoing: boolean) {
	if (/^(?:(?:legal|copyright|privacy) notice|إشعار (?:قانوني|حقوق)|إنذار قانوني)/iu.test(subject)) return null;
	if (outgoing) return closesExchange(body) ? "fyi" : "waiting";
	if (REQUEST.test(body) && !BROADCAST_CUE.test(body)) return "needs_reply";
	if (ACKNOWLEDGEMENT.test(body.trim()) || /^(?:fyi|for your information)\b/i.test(body)) return "fyi";
	return undefined;
}

export function classifyMessage(mail: ClassificationInput, outgoing = false): MessageClassification {
	const formatted = /^(.*?)<([^<>]+)>\s*$/.exec(mail.sender);
	const sender = (formatted?.[2] ?? mail.sender).trim().toLowerCase();
	const domain = sender.split("@")[1] ?? "";
	const senderName = (mail.senderName || formatted?.[1])?.trim().replace(/^"|"$/g, "");
	const body = mail.body ?? "";
	const headers = readMessageHeaders(mail.rawHeaders);
	const headerMap = new Map(headers.map(({ key, value }) => [key.toLowerCase(), value.trim().toLowerCase()]));
	const perimeter = trustedPerimeter(headers);
	const trace = perimeter.find(({ key, value }) => key.toLowerCase() === "authentication-results" && /^mx\.cloudflare\.net\s*;/i.test(value));
	const parts = trace?.value.toLowerCase().split(";").map((part) => part.trim()) ?? [];
	const auth = authentication(parts, domain);
	const meta = outgoing ? null : metaTrust({ ...mail, senderName }, domain, perimeter, parts);
	const authenticity = outgoing ? "unverified"
		: meta === "lookalike" || auth.failed || impersonatesNotice({ ...mail, senderName }, domain) || impersonatesAccountBrand(senderName, domain, mail.subject) ? "lookalike"
		: meta === "authenticated" || auth.authenticated ? "authenticated" : "unverified";
	const hasMetaNotice = meta === "authenticated" && headerMap.has("x-facebook-notify");
	const feedback = !outgoing && body.length <= 420 && /^rate (?:your|this) (?:conversation|support experience)\b/iu.test(body.trim());
	const kind = outgoing ? "person" : authenticity === "lookalike" || hasMetaNotice ||
		authenticity === "authenticated" && noticeOf(mail.subject) === "urgent" ? "notification" : messageKind({ ...mail, senderName }, sender, headerMap, feedback);
	const account = kind === "notification" || kind === "receipt";
	const notice = authenticity !== "lookalike" && account ? noticeOf(mail.subject) : null;
	const critical = notice === "urgent" && authenticity === "authenticated";
	const outreach = !outgoing && kind === "person" && OUTREACH.test(`${mail.subject}\n${body.slice(0, 1800)}`);
	const badge = authenticity !== "authenticated" ? null : meta === "authenticated"
		? hasMetaNotice ? POLICY_NOTICE.test(mail.subject) ? "verified_meta_policy" : "verified_meta" : null
		: notice ? "verified" : null;
	const label = kind === "person" ? deterministicLabel(body, mail.subject, outgoing) : null;
	const identity = authenticity === "lookalike" ? { company: null, role: null } : senderIdentity(domain, senderName, body);
	if (domain === "stripe.com" && kind !== "person" && senderName && !/^stripe$/i.test(senderName)) {
		identity.company = senderName.replace(/,?\s+(?:Inc\.?|LLC)$/i, "");
	}
	const permanentBounce = kind === "bounce" && (/^(?:undeliver|mail delivery failed|address not found)|^delivery status notification.*failure/i.test(mail.subject) ||
		/\b(?:permanent|diagnostic-code: [a-z]+; 5\d\d)\b/i.test(body));
	return { kind, authenticity, notice, critical, outreach, feedback, permanentBounce, badge, ...identity, label: label ?? null, needsModelLabel: label === undefined || kind === "notification" && authenticity === "authenticated" && notice === "account" };
}

const URGENT = new RegExp([
	String.raw`\b(?:account|page|business(?: portfolio)?|ad account|subscription|service|sending)\b.{0,60}\b(?:has been|was|is|got)\s+(?:disabled|suspended|restricted|locked|deactivated|terminated|banned|closed)\b`,
	String.raw`\bpayment\b.{0,40}\b(?:fail(?:ed|ure)?|declined|unsuccessful|past due|overdue)\b|\b(?:failed|declined|unsuccessful) payment\b`,
	String.raw`\bcard (?:was |has been )?declined\b`,
	String.raw`\bsecurity alert\b|\bnew (?:sign[- ]?in|login|device)\b|\b(?:unusual|suspicious) (?:sign[- ]?in|login|activity)\b|\bpassword (?:was |has been )?(?:changed|reset)\b`,
	String.raw`تم (?:تعطيل|تقييد|إيقاف) (?:حسابك|صفحتك|حساب)|فشل(?:ت)? (?:عملية )?الدفع|تنبيه أمني`,
].join("|"), "iu");

const ACTION = /\baction required\b|\b(?:low|insufficient) (?:balance|credit|funds)\b|\b(?:balance|credits?) (?:is|are) (?:low|running low|exhausted)\b|\bcard (?:expir(?:ed|es|ing))\b|\b(?:account|service|subscription) (?:will be )?(?:suspended|paused|deactivated)\b|\bfinal notice\b/i;

const BILLING = /\b(?:receipts?|invoices?|payments?|paid|charged|refund(?:ed)?|billing|subscriptions?|renew(?:s|al|ed)?)\b|(?:إيصال|فاتورة)/iu;
const SECURITY = /\b(?:verification code|verify (?:your )?(?:email|account|login|identity|sign[- ]?in)|(?:sign[- ]?in|login|log[- ]?in) (?:code|link|attempt)|sign[- ]?in to|password|two[- ]factor|2fa|security alert|(?:new|trusted) (?:sign[- ]?in|login|device)|unusual (?:sign[- ]?in|login|activity))\b|(?:تنبيه أمني|تسجيل (?:ال)?دخول|رمز التحقق)/iu;
const ACCOUNT = /\baccount (?:id|email|verified|created)\b/iu;
const REPLY = /^\s*(?:re|fwd?)\s*:/i;


function noticeOf(subject: string): MessageClassification["notice"] {
	if (REPLY.test(subject)) return null;
	if (URGENT.test(subject)) return "urgent";
	if (ACTION.test(subject)) return "action";
	return BILLING.test(subject) || SECURITY.test(subject) || ACCOUNT.test(subject) ? "account" : null;
}
