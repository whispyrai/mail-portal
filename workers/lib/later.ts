import { z } from "zod";
import { MAX_SNOOZE_DELAY_MS, MIN_SNOOZE_DELAY_MS, SnoozeValidationError } from "./snooze.ts";

const boundedId = z.string().trim().min(1).max(256);
const LaterRequestSchema = z
	.object({
		conversationId: boundedId,
		emailId: boundedId,
		folderId: z.string().trim().min(1).max(128),
		until: z.string().max(40),
		onlyIfNoReply: z.boolean().default(false),
	})
	.strict();

export type LaterRequest = z.infer<typeof LaterRequestSchema>;

/** One Later request: the conversation as listed in a folder, and when it comes back. */
export function normalizeLaterRequest(input: unknown, now = Date.now()): LaterRequest {
	const parsed = LaterRequestSchema.safeParse(input);
	if (!parsed.success) throw new SnoozeValidationError("Later request is invalid");
	const until = Date.parse(parsed.data.until);
	if (!Number.isFinite(until) || until < now + MIN_SNOOZE_DELAY_MS || until > now + MAX_SNOOZE_DELAY_MS) {
		throw new SnoozeValidationError("Later time is outside the supported range");
	}
	return { ...parsed.data, until: new Date(until).toISOString() };
}

/** An active follow-up reminder from the retired D1 table, moved into Later on first read. Times are epoch ms. */
export interface LegacyReminder {
	id: string;
	ownerUserId: string;
	conversationKey: string;
	baselineMessageDate: number;
	remindAt: number;
	createdAt: number;
}
