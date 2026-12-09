import { parseRecipientText } from "../../shared/recipient-addresses.ts";
import { replyRecipientFields } from "./recipient-input.ts";

type Message = Parameters<typeof replyRecipientFields>[0]["original"];

export function replyAllRecipientCount(message: Message, mailboxAddress: string): number {
	const { to, cc } = replyRecipientFields({ original: message, mailboxAddress, all: true });
	return parseRecipientText(to).length + parseRecipientText(cc).length;
}

export function newestReplyAllMessage<T extends Message>(oldestFirst: readonly T[], mailboxAddress: string): T | undefined {
	let match: T | undefined;
	let count = 0;
	for (const message of oldestFirst) {
		const next = replyAllRecipientCount(message, mailboxAddress);
		if (next >= count) {
			match = message;
			count = next;
		}
	}
	return match;
}
