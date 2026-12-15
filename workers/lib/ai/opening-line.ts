import { parseRecipientText } from "../../../shared/recipient-addresses.ts";
import { emailAddress } from "./replyable-mail.ts";
import type { LedgerView } from "../../../shared/conversation-ledger.ts";
import type { SentWriting } from "./writing.ts";
import type { Env } from "../../types.ts";
import { makeDraft, type MailEvidence } from "./drafts.ts";
import { AiPaused } from "./usage.ts";
import type { CompanyNotes } from "../prompts.ts";

export async function writeOpeningLine(env: Env, input: {
	mailboxId: string;
	actorUserId: string;
	recipient: { email: string; name?: string };
	evidence: MailEvidence[];
	ledger?: LedgerView | null;
	examples: SentWriting[];
	company: CompanyNotes;
	shared: boolean;
	message: string;
}): Promise<{ line: string } | { abstain: true }> {
	const recipient = input.recipient.email.toLowerCase();
	const thread = input.evidence.filter((mail) =>
		emailAddress(mail.sender) === recipient || parseRecipientText(mail.recipient ?? "").includes(recipient));
	if (!thread.length || !input.message.trim()) return { abstain: true };
	try {
		const ledger = input.ledger ? { ...input.ledger, theirs: input.ledger.theirs.filter(({ address }) => address.toLowerCase() === recipient) } : null;
		const { text } = await makeDraft(env, {
			request: { kind: "new", recipient: [input.recipient.name, input.recipient.email].filter(Boolean).join(" "),
				prompt: input.message.slice(0, 2000) },
			mailboxId: input.mailboxId, actorUserId: input.actorUserId, thread, shared: input.shared,
			company: input.company, examples: input.examples, ledger, bulkOpening: true,
		});
		if (!text.trim() || text.length > 300 || /[\[\]\r\n]/u.test(text)) return { abstain: true };
		return { line: text };
	} catch (error) {
		// One person's line that could not be written leaves that person without one; a paused budget stops the batch.
		if (error instanceof AiPaused) throw error;
		return { abstain: true };
	}
}
