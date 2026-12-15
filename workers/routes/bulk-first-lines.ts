import type { Context } from "hono";
import { z } from "zod";
import { readDraftMailbox, readDraftVoice } from "../lib/ai/prepare-draft.ts";
import { writeOpeningLine } from "../lib/ai/opening-line.ts";
import { readCompanyNotes } from "../lib/ai/writing.ts";
import { threadEvidence } from "../lib/ai/thread.ts";
import { AiPaused } from "../lib/ai/usage.ts";
import { BULK_LIMITS } from "../lib/bulk-job-admission.ts";
import type { MailboxContext } from "../lib/mailbox.ts";

const FirstLinesBody = z.object({
	message: z.string().trim().min(1).max(BULK_LIMITS.bodyChars),
	recipients: z.array(z.object({
		email: z.string().email().max(BULK_LIMITS.emailChars),
		name: z.string().max(BULK_LIMITS.recipientValueChars).optional(),
	})).min(1).max(25),
}).strict();

/**
 * An optional first line per bulk recipient, written only from what this mailbox already knows about them (the latest
 * conversation with that person). A recipient we know nothing about gets no line,
 * and the engine may still abstain; the writer reviews every line before anything is sent.
 */
export async function handleBulkFirstLines(c: Context<MailboxContext>) {
	const session = c.get("session");
	if (!session) return c.json({ error: "Unauthorized" }, 401);
	const parsed = FirstLinesBody.safeParse(await c.req.json().catch(() => null));
	if (!parsed.success) return c.json({ error: "Send up to 25 recipients and the message." }, 400);
	const { message, recipients } = parsed.data;
	const stub = c.var.mailboxStub;
	try {
		const [history, box, company] = await Promise.all([
			stub.bulkRecipientHistory(recipients.map(({ email }) => email)),
			readDraftMailbox(c.env, c.var.authorizedMailboxId),
			readCompanyNotes(c.env),
		]);
		const examples = box ? await readDraftVoice(c.env, stub, box) : [];
		// Five at a time keeps a batch of people we know well inside one request's time.
		const lines: { email: string; line: string | null }[] = [];
		for (let start = 0; start < recipients.length; start += 5) {
			lines.push(...await Promise.all(recipients.slice(start, start + 5).map(async (recipient, offset) => {
				const rows = history[start + offset]?.rows ?? [];
				if (!rows.length) return { email: recipient.email, line: null };
				const written = await writeOpeningLine(c.env, {
					mailboxId: c.var.authorizedMailboxId,
					actorUserId: session.sub,
					recipient, ledger: history[start + offset]?.ledger, examples, company, shared: box?.shared ?? false,
					evidence: await threadEvidence(stub, rows, c.env),
					message,
				});
				return { email: recipient.email, line: "line" in written ? written.line : null };
			})));
		}
		return c.json({ lines });
	} catch (error) {
		if (error instanceof AiPaused) return c.json({ error: error.message, code: "ai_paused" }, 503);
		console.error("[bulk-send] first lines failed", { errorName: error instanceof Error ? error.name : "UnknownError" });
		return c.json({ error: "First lines could not be written. Try again." }, 503);
	}
}
