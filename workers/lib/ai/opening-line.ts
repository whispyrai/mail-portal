import type { Env } from "../../types.ts";
import { makeDraft, UnsupportedDraft, type MailEvidence } from "./drafts.ts";
import { AiTimedOut } from "./usage.ts";
import { readCompanyNotes } from "./writing.ts";

export async function writeOpeningLine(env: Env, input: {
	mailboxId: string;
	actorUserId: string;
	recipient: { email: string; name?: string };
	evidence: MailEvidence[];
	message: string;
}): Promise<{ line: string } | { abstain: true }> {
	if (!input.evidence.length || !input.message.trim()) return { abstain: true };
	try {
		const { text } = await makeDraft(env, {
			request: { kind: "new", recipient: [input.recipient.name, input.recipient.email].filter(Boolean).join(" "),
				prompt: input.message.slice(0, 2000) },
			mailboxId: input.mailboxId, actorUserId: input.actorUserId, thread: input.evidence, shared: false,
			company: await readCompanyNotes(env), examples: [], signature: "", bulkOpening: true,
		});
		if (text.length > 300 || /[\[\]\r\n]/u.test(text)) return { abstain: true };
		return { line: text };
	} catch (error) {
		if (error instanceof UnsupportedDraft || error instanceof AiTimedOut) return { abstain: true };
		throw error;
	}
}
