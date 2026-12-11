import { Folders } from "../../../shared/folders.ts";
import type { MailEvidence } from "./drafts.ts";
import { isMachineMail, readMessageHeaders } from "./mail-signals.ts";

export function emailAddress(value: string) {
	return (value.match(/<([^<>\s]+@[^<>\s]+)>/)?.[1] ??
		value.match(/[\w.+-]+@[\w.-]+/)?.[0] ?? "").toLowerCase();
}

const NO_REPLY = /^(?:no[._-]?reply|do[._-]?not[._-]?reply|notifications?|notify|mailer-daemon|postmaster)(?:[+._-][^@]*)?@/i;
const BULK_FOOTER = /^\s*(?:unsubscribe\b|manage (?:your )?(?:email |subscription )?preferences\b)/im;
const NO_REPLY_SUBJECT = /^(?:(?:please |let['’]s )?(?:verify|confirm) (?:your )?.{0,55}\b(?:email|account|login|sign[ -]?in)\b|reset (?:your )?password\b|your secure link\b|(?:web analytics|weekly error) (?:weekly )?digest\b|your\b.{0,80}\b(?:receipt|(?:sign[ -]?in|verification|one[ -]time) code)\b|welcome to\b.{0,45}\byour code:|\[facebook\]|facebook notification:)/i;
const CODE_MAIL = /\b(?:verification|login|sign[ -]?in|security|one[ -]time) code\s*(?:is\s+|:\s*)\d{4,8}\b/i;
const CODE_INSTRUCTIONS = /\b(?:this code expires|use this code to|if you (?:did not|didn't) request)\b/i;
const WHISPYR_NOTICE = /^(?:you have been invited!|(?:missed )?reminder:|a quick reminder for your meeting\b|whispyr ai (?:set|moved) (?:a|your) reminder\b|new leads? (?:assigned|notification)\b|your whatsapp connection (?:failed|was disconnected)\b)|\bmentioned you$/i;
const ADVANCE_FEE = /\b(?:next of kin|beneficiary of|unclaimed (?:funds|inheritance)|consignment box|(?:receive|transfer)(?: and manage)? (?:the|this) (?:sum|funds?)|fund manager)\b/i;
const FREE_SENDER = /@(?:gmail|googlemail|outlook|hotmail|live|yahoo|icloud|proton(?:mail)?|aol)\.(?:com|me)$/i;
export const SURVEY = /(?:rate (?:our|your) (?:conversation|support|experience)|how (?:did we do|would you rate)|customer satisfaction (?:survey|rating))/i;

export function isReplyableDraftMail(mail: MailEvidence) {
	const from = emailAddress(mail.sender);
	const headers = new Map(readMessageHeaders(mail.rawHeaders).map(({ key, value }) => [key.toLowerCase(), value]));
	const replyTo = emailAddress(headers.get("reply-to") ?? "");
	const bulkTransport = headers.has("x-mandrill-user") && headers.has("x-report-abuse");
	const calendarInvite = headers.has("x-google-calendar-notification") || /^(?:(?:updated )?invitation|accepted|declined|tentatively accepted|cancell?ed event)(?: with note)?:.+ @ /i.test(mail.subject);
	if (!from || calendarInvite || mail.folderId === Folders.SUSPICIOUS || mail.folderId === Folders.SPAM || NO_REPLY.test(replyTo) || isMachineMail({ ...mail, sender: from }) ||
		(bulkTransport && (!replyTo || BULK_FOOTER.test(mail.body))) ||
		NO_REPLY_SUBJECT.test(mail.subject) || (FREE_SENDER.test(from) && ADVANCE_FEE.test(mail.body)) || SURVEY.test(`${mail.subject}\n${mail.body}`) ||
		(CODE_MAIL.test(mail.body) && CODE_INSTRUCTIONS.test(mail.body))) return false;
	return !/@(?:whispyrcrm|whispyrai)\.com$/i.test(from) ||
		!(WHISPYR_NOTICE.test(mail.subject) || /Questions\?\s+hello@whispyrai\.com\s+©\s+\d{4}\s+Whispyr AI/i.test(mail.body));
}
