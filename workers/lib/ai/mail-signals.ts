import { Folders } from "../../../shared/folders.ts";

type SignalMail = { sender: string; senderName?: string; subject: string; rawHeaders?: string | null };
type Header = { key: string; value: string };

export function readMessageHeaders(value: string | null | undefined): Header[] {
	try {
		const headers: unknown = JSON.parse(value ?? "[]");
		return Array.isArray(headers) ? headers.filter((entry): entry is Header =>
			typeof entry?.key === "string" && typeof entry?.value === "string") : [];
	} catch { return []; }
}

const MACHINE_SENDER = /^(?:no[._-]?reply|do[._-]?not[._-]?reply|notifications?|notify|newsletters?|alerts?|mailer-daemon|postmaster|bounce|testflight|system|automation|receipts?|billing|grafana|upcoming[._-]invoice|failed[._-]payments)[+._-]?[^@]*@|@(?:accounts\.google\.com|facebookmail\.com|testflight\.apple\.com|workos-mail\.com|healthchecks\.io)$/i;
const MACHINE_SUBJECT = /^(?:automatic reply\b|auto(?:matic)?[- ]?response\b|out of (?:the )?office\b|undeliver(?:able|ed)\b|delivery (?:status notification|failure)\b|mail delivery failed\b|your (?:sign[ -]?in|login|verification|security|one-time) code\b|sign in to\b|log in to\b|verify your email address\b|(?:sign[ -]?in|verification) code\b|payment receipt\b|receipt (?:for|from)\b|your\b.{0,45}\breceipt\b|testflight\b)/i;
const APP_REMINDER = /^don['’]t forget\b/i;

function metaDomain(domain: string) {
	return /(?:^|\.)(?:facebookmail\.com|facebook\.com|meta\.com|whatsapp\.com|whatsapp\.net)$/.test(domain);
}

export function senderTrust(mail: SignalMail): "verified_meta" | "suspected_phishing" | null {
	const address = /<([^<>]+)>\s*$/.exec(mail.sender)?.[1] ?? mail.sender;
	const domain = address.split("@").at(-1)?.toLowerCase().trim() ?? "";
	const isMetaDomain = metaDomain;
	const subject = mail.subject;
	const claimsMeta = isMetaDomain(domain)
		|| /^(?:meta|facebook|whatsapp)(?:\s+(?:business|support|security|team|notification)s?)*$/i.test(mail.senderName?.trim() ?? "")
		|| /^(?:facebook|meta|whatsapp) (?:business )?notification\s*:/i.test(subject)
		|| /\b(?:activate|protect|claim|verify)\b.{0,90}\b(?:meta verified|blue badge|facebook (?:page|business)|whatsapp business)\b/i.test(subject)
		|| /^(?:your (?:meta|facebook|whatsapp)\b.+(?:disabled|restricted|verification|policy)|review update for your (?:meta|facebook|whatsapp)\b|(?:meta|facebook|whatsapp)(?:['’]s)?\b.{0,60}\b(?:policy violation|blue badge|account restriction)|(?:automated confirmation|action required)\b.{0,60}\b(?:meta|facebook|whatsapp)\b)/i.test(subject);
	if (!claimsMeta) return null;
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
	return passed("dkim", "header\\.d") && passed("dmarc", "header\\.from", true) && spf
		? "verified_meta" : "suspected_phishing";
}

export function isMachineMail(mail: SignalMail): boolean {
	if (MACHINE_SENDER.test(mail.sender) || MACHINE_SUBJECT.test(mail.subject) ||
		(APP_REMINDER.test(mail.subject) && /@(?:whispyrcrm|whispyrai)\.com$/i.test(mail.sender)) ||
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

const REQUEST = /[?؟]|\b(?:could you|can you|would you|please (?:send|confirm|share|let me know|reply|provide)|let me know|looking for)\b|(?:ممكن|محتاج|عايز|أبغى|ارجو|يرجى)/iu;
export function rulePeopleLabel(mail: SignalMail & { body: string }, outgoing: boolean) {
	const text = `${mail.subject}\n${mail.body}`;
	if (isMachineMail(mail) || /^(?:(?:legal|copyright|privacy) notice|إشعار (?:قانوني|حقوق)|إنذار قانوني)/iu.test(mail.subject)) return null;
	if (outgoing) return "waiting";
	if (REQUEST.test(text)) return "needs_reply";
	if (/^(?:thanks|thank you|got it|received|noted|تمام|شكرا|شكراً|تسلم)[!.،\s]*$/iu.test(mail.body.trim()) ||
		/^(?:fyi|for your information)\b/i.test(mail.body)) return "fyi";
	return undefined;
}

export function qualifiesForBrief(messages: Array<SignalMail & { body: string }>) {
	return !messages.some((mail) => senderTrust(mail) === "suspected_phishing") &&
		(messages.length >= 3 || messages.some(({ body }) => body.length >= 1300)) &&
		messages.some((mail) => !isMachineMail(mail));
}


export function listSenderTrust(
	row: { folder_id?: string | null; sender?: string | null; sender_name?: string | null; subject?: string | null },
	rawHeaders?: string | null,
) {
	if (row.folder_id === Folders.SUSPICIOUS) return "suspected_phishing";
	if (row.folder_id === Folders.SENT || row.folder_id === Folders.DRAFT || row.folder_id === Folders.OUTBOX) return null;
	return senderTrust({ sender: row.sender ?? "", senderName: row.sender_name ?? undefined, subject: row.subject ?? "", rawHeaders });
}
