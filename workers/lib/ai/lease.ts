import { AiTimedOut } from "./deadline.ts";

export async function acquireAiLease(db: D1Database, key: string, signal?: AbortSignal) {
	const token = crypto.randomUUID();
	const until = Date.now() + 90_000;
	while (Date.now() < until) {
		signal?.throwIfAborted();
		const now = Date.now();
		const claimed = await db.prepare(`INSERT INTO ai_inference_leases (cache_key, token, expires_at) VALUES (?, ?, ?)
			ON CONFLICT(cache_key) DO UPDATE SET token = excluded.token, expires_at = excluded.expires_at
			WHERE ai_inference_leases.expires_at <= ?
			RETURNING token`).bind(key, token, now + 90_000, now).first<{ token: string }>();
		if (claimed?.token === token) {
			return {
				async verify() {
					const row = await db.prepare("SELECT token FROM ai_inference_leases WHERE cache_key = ? AND expires_at > ?")
						.bind(key, Date.now()).first<{ token: string }>();
					if (row?.token !== token) throw new AiTimedOut();
				},
				async release() {
					await db.prepare("DELETE FROM ai_inference_leases WHERE cache_key = ? AND token = ?")
						.bind(key, token).run();
				},
			};
		}
		await new Promise<void>((resolve) => setTimeout(resolve, 180));
	}
	throw new AiTimedOut();
}
