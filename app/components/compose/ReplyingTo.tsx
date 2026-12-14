import { firstName } from "~/components/email-panel/conversation-facts";
import { prefixedSubject } from "~/lib/compose-initialization";
import type { Email } from "~/types";
import { htmlToSnippet } from "../../../shared/html-text.ts";
import { BidiText } from "~/components/ui/BidiText";

/**
 * A reply under its conversation says what it answers: whose message and its first words, and the subject it goes out
 * with whenever that is not the one the conversation shows (a reply to one message of a thread takes that message's).
 */
export function ReplyingTo({ original, own, subject, shownSubject }: { original: Email; own: boolean; subject: string; shownSubject: string }) {
	const words = htmlToSnippet(original.snippet || original.body || "", 160);
	const differs = prefixedSubject(subject, "Re").toLowerCase() !== prefixedSubject(shownSubject, "Re").toLowerCase();
	return (
		<div className="grid min-w-0 gap-0.5 text-xs text-kumo-subtle">
			<p className="flex min-w-0 items-baseline gap-1">
				<span className="shrink-0">Replying to</span>
				<bdi className="shrink-0 font-medium text-kumo-default">{own ? "your message" : firstName(original.sender_name || original.sender)}</bdi>
				{words && <BidiText as="span" text={`“${words}”`} className="min-w-0 truncate" />}
			</p>
			{differs && <p className="min-w-0 truncate">Subject <bdi className="text-kumo-default">{subject}</bdi></p>}
		</div>
	);
}
