import { Folders } from "../../../shared/folders.ts";
import type { MailEvidence } from "./drafts.ts";

export function emailAddress(value: string) {
	return (value.match(/<([^<>\s]+@[^<>\s]+)>/)?.[1] ??
		value.match(/[\w.+-]+@[\w.-]+/)?.[0] ?? "").toLowerCase();
}

export function isReplyableDraftMail(mail: MailEvidence, mailboxId = "") {
	const from = emailAddress(mail.sender);
	if (!from || mail.place === Folders.JUNK || mail.place === Folders.TRASH) return false;
	const domain = mailboxId.toLowerCase().split("@")[1];
	const internal = domain && from.endsWith("@" + domain) && emailAddress(mail.recipient || mailboxId).endsWith("@" + domain);
	return !internal && mail.classification?.kind === "person";
}
