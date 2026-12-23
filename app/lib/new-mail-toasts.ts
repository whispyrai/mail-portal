import type { MailArrival } from "../../shared/mailbox-change-feed.ts";
import { NO_SUBJECT } from "./concepts.ts";

/** Names in a line, two at most and then how many more, each kept in its own direction (Arabic beside English). */
function named(names: readonly string[]) {
	const [first, second, ...more] = [...new Set(names)].map((name) => `\u2068${name}\u2069`);
	if (!second) return first;
	return more.length ? `${first}, ${second} and ${more.length} more` : `${first} and ${second}`;
}

/**
 * The one toast for what just arrived, a message counted once however many of the person's mailboxes it reached. A
 * mailbox this device is registered with (`covered`) is told by the browser's own notification, so its messages have none.
 */
export function newMailToast(arrived: Readonly<Record<string, readonly MailArrival[]>>, covered: (mailboxId: string) => boolean, told: Set<string>) {
	const entries = Object.entries(arrived);
	for (const [mailboxId, arrivals] of entries) if (covered(mailboxId)) for (const { message } of arrivals) told.add(message);
	const reached = entries.flatMap(([mailboxId, arrivals]) => arrivals.filter(({ message }) => !told.has(message)).map((mail) => ({ ...mail, mailboxId })));
	const mail = [...new Map(reached.map((each) => [each.message, each])).values()];
	if (!mail.length) return null;
	for (const { message } of mail) told.add(message);
	const boxes = [...new Set(reached.map(({ mailboxId }) => mailboxId))];
	const to = `To ${named(boxes.length > 1 ? boxes.map((box) => box.split("@")[0]) : boxes)}`;
	if (mail.length > 1) return { title: `${mail.length} new emails`, description: `${to}\nFrom ${named(mail.map(({ sender }) => sender))}` };
	return { title: `New email from ${mail[0].sender}`, description: `${to}\n${mail[0].subject || NO_SUBJECT}` };
}
