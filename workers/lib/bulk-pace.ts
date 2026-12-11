/**
 * The one sending-rate setting. SES allows an account a maximum send rate per second (its MaxSendRate, per region,
 * shared by every mailbox on the account). SES_MAX_SEND_RATE holds that number; bulk recipients enter the outbox at
 * it, and every ETA is read from it. A 429 from SES still pauses the mailbox, so a wrong setting slows a campaign
 * down but never fails a message.
 */
export function sesSendRate(env: { SES_MAX_SEND_RATE?: string }): number {
	const rate = Number(env.SES_MAX_SEND_RATE);
	return Number.isFinite(rate) && rate > 0 ? rate : 1;
}

/** The next recipient's turn: one interval after the last, never banking more than a second of idle time. */
export function nextBulkEnqueueAt(previous: number | undefined, now: number, rate: number): number {
	return Math.max(previous ?? now, now - 1_000) + 1_000 / rate;
}

/** When `remaining` recipients will all have been handed to SES, starting no earlier than a provider pause ends. */
export function bulkEtaAt(remaining: number, rate: number, now: number, pausedUntil = 0): number {
	return Math.max(now, pausedUntil) + Math.ceil((remaining * 1_000) / rate);
}
