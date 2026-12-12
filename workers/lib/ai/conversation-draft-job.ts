import type { Env } from "../../types.ts";
import { resolveAiCostControlConfig, type AiCostEnvironment } from "../ai-cost-control.ts";
import { NothingToAnswer, UnsupportedDraft } from "./drafts.ts";
import { aiDeadline, AiPaused, AiTimedOut } from "./usage.ts";

type JobResult<T> =
	| { state: "pending"; owner: string }
	| { state: "ready"; draft: T }
	| { state: "nothing"; reason: string; canWriteAnyway: boolean }
	| { state: "unsupported"; message: string }
	| { state: "paused" | "timeout" };

const LEASE_MS = 70_000;

export function conversationDraftJob(env: Env, mailboxId: string, key: string[]) {
	const environment = resolveAiCostControlConfig(env as unknown as AiCostEnvironment).environment;
	const cacheKey = JSON.stringify(["conversation-draft-v17", ...key]);
	const scope = [environment, cacheKey, mailboxId] as const;
	const match = "environment = ? AND cache_key = ? AND mailbox_scope = ?";
	const read = async <T>() => {
		const row = await env.DB.prepare(`SELECT value_json FROM ai_response_cache WHERE ${match} AND expires_at > ?`)
			.bind(...scope, Date.now()).first<{ value_json: string }>();
		return row ? JSON.parse(row.value_json) as JobResult<T> : null;
	};
	const join = async <T>(write: () => Promise<T>, before: number, signal?: AbortSignal): Promise<T> => {
		const owner = JSON.stringify({ state: "pending", owner: crypto.randomUUID() });
		while (Date.now() < before) {
			signal?.throwIfAborted();
			const current = await read<T>();
			switch (current?.state) {
				case "ready": return current.draft;
				case "nothing": throw new NothingToAnswer(current.reason, current.canWriteAnyway);
				case "unsupported": throw new UnsupportedDraft(current.message);
				case "paused": throw new AiPaused();
				case "timeout": throw new AiTimedOut();
			}
			if (!current) {
				const now = Date.now();
				const claim = await env.DB.prepare(`INSERT INTO ai_response_cache
					(environment, cache_key, mailbox_scope, mailbox_id, feature, value_json, created_at, expires_at)
					VALUES (?, ?, ?, ?, 'conversation_draft', ?, ?, ?)
					ON CONFLICT(environment, cache_key, mailbox_scope) DO UPDATE SET
						value_json = excluded.value_json, created_at = excluded.created_at, expires_at = excluded.expires_at
					WHERE ai_response_cache.expires_at <= excluded.created_at`)
					.bind(...scope, mailboxId, owner, now, now + LEASE_MS).run();
				if (claim.meta.changes) {
					const settle = (result: JobResult<T>, ttl: number) => env.DB.prepare(
						`UPDATE ai_response_cache SET value_json = ?, expires_at = ? WHERE ${match} AND value_json = ?`)
						.bind(JSON.stringify(result), Date.now() + ttl, ...scope, owner).run();
					try {
						const draft = await write();
						await settle({ state: "ready", draft }, 7 * 86_400_000);
						return draft;
					} catch (error) {
						const result = error instanceof NothingToAnswer ? { state: "nothing", reason: error.reason ?? "", canWriteAnyway: error.canWriteAnyway } as const
							: error instanceof UnsupportedDraft ? { state: "unsupported", message: error.message } as const
							: error instanceof AiPaused ? { state: "paused" } as const
							: { state: "timeout" } as const;
						await settle(result, result.state === "nothing" ? 120_000 : 3_000);
						throw error;
					}
				}
			}
			await new Promise<void>((resolve) => setTimeout(resolve, 750));
		}
		throw new AiTimedOut();
	};
	return {
		async ready<T>() {
			const result = await read<T>();
			return result?.state === "ready" ? result.draft : null;
		},
		run<T>(write: () => Promise<T>, signal?: AbortSignal, defer?: (work: Promise<unknown>) => void) {
			const started = Date.now();
			// A tab can stop waiting without cancelling the draft another tab or the arrival worker is waiting for.
			const work = join(() => aiDeadline(write(), LEASE_MS - 2_000), started + LEASE_MS, defer ? undefined : signal);
			defer?.(work);
			return aiDeadline(work, LEASE_MS, signal);
		},
	};
}
