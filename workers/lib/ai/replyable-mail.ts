import { Folders } from "../../../shared/folders.ts";
import type { MailEvidence } from "./drafts.ts";
import { isMachineMail, readMessageHeaders } from "./mail-signals.ts";

export function emailAddress(value: string) {
	return (value.match(/<([^<>\s]+@[^<>\s]+)>/)?.[1] ??
		value.match(/[\w.+-]+@[\w.-]+/)?.[0] ?? "").toLowerCase();
}

export function isReplyFeedback(mail: MailEvidence) {
	const text = mail.body.trim();
	return text.length <= 420 && /^rate (?:your|this) (?:conversation|support experience)\b/iu.test(text);
}

export function isReplyableDraftMail(mail: MailEvidence, mailboxId = "") {
	const from = emailAddress(mail.sender);
	if (!from || [Folders.JUNK, Folders.TRASH, "suspicious", "junk"].some((folder) => folder === mail.folderId)) return false;
	const headers = new Map(readMessageHeaders(mail.rawHeaders).map(({ key, value }) => [key.toLowerCase(), value.trim().toLowerCase()]));
	const replyTo = emailAddress(headers.get("reply-to") ?? "");
	const domain = mailboxId.toLowerCase().split("@")[1];
	const internal = domain && from.endsWith("@" + domain) && emailAddress(mail.recipient || mailboxId).endsWith("@" + domain);
	return !internal && !isReplyFeedback(mail) && !isMachineMail(mail) &&
		!(replyTo && isMachineMail({ ...mail, sender: replyTo })) &&
		!headers.has("list-id") && !headers.has("list-unsubscribe") &&
		!["bulk", "list", "junk"].includes(headers.get("precedence") ?? "") &&
		[undefined, "no"].includes(headers.get("auto-submitted")) &&
		!headers.has("x-google-calendar-notification") && !headers.get("content-type")?.includes("text/calendar");
}
