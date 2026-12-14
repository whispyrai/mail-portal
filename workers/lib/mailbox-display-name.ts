import type { Env } from "../types.ts";

export async function mailboxDisplayName(env: Env, address: string): Promise<string | null> {
	const settings = await env.BUCKET.get(`mailboxes/${address}.json`);
	return (await settings?.json<{ fromName?: string }>())?.fromName?.trim() || null;
}
