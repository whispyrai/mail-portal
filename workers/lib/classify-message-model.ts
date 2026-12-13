import { z } from "zod";
import { aiContextAsUntrustedData } from "./ai-input-bounds.ts";
import { modelText, runTextModel } from "./ai/usage.ts";
import type { Env } from "../types.ts";
import { AI_LABELS } from "../../shared/conversation.ts";
import type { MessageClassification } from "../../shared/message-classification.ts";

const labelSchema = z.enum(AI_LABELS);

export function refineMessageClassification(env: Env, mailboxId: string, input: {
	id: string; subject: string; body: string; classification: MessageClassification;
}) {
	const { id, classification, subject, body } = input;
	const evidence = { kind: classification.kind, subject: subject.slice(0, 200),
		body: body.length <= 1800 ? body : body.slice(0, 1200) + "\n…\n" + body.slice(-600) };
	return runTextModel(env, { feature: "people_label", mailboxId }, {
		cacheVersion: ["classification", 1, id, evidence],
		maxTokens: 85,
		messages: [
			{ role: "system", content: "Triage an incoming email for the mailbox owner. Use needs_reply for a person awaiting an answer, decision or concrete next step. Use waiting for a next step that belongs to the correspondent. Use fyi for delivery tests, invitations handled outside email, promotional pitches, and completed exchanges. Use critical=yes for an account suspension, blocked payment or security change requiring timely action. Use outreach=yes for a sender pitching their own product, event, sponsorship or service to the mailbox owner. On line 1 write one stable code: needs_reply, waiting, or fyi. On line 2 write critical=yes or critical=no, then outreach=yes or outreach=no." },
			aiContextAsUntrustedData(JSON.stringify(evidence), { label: "MAIL", maxChars: 2400 }),
		],
		decode(raw) {
			const [label, flags] = modelText(raw).split(/\r?\n/);
			return {
				label: classification.kind === "person" ? labelSchema.parse(label?.trim()) : null,
				critical: /\bcritical=yes\b/i.test(flags ?? ""), outreach: /\boutreach=yes\b/i.test(flags ?? ""),
				citation: id,
			};
		},
	});
}
