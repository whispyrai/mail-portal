import { parseAiSearchInterpreterRequest, type AiSearchInterpreterResponse } from "../../shared/ai-search-interpreter.ts";
import type { Env } from "../types.ts";
import { runAiFrame } from "./ai/frame.ts";
import { AiPaused } from "./ai/usage.ts";
import { resolveAiCostControlConfig } from "./ai-cost-control.ts";
import {
	AI_SEARCH_INTERPRETER_AI_CONFIG,
	buildAiSearchInterpreterModelMessages,
	localDateForTimezone,
	parseAiSearchInterpreterModelOutput,
	snapshotAiSearchCatalog,
	validateSearchInterpretation,
} from "./ai-search-interpreter.ts";
import { mailboxAccess } from "./mailbox-access.ts";

export class AiSearchInterpreterAccessRevokedError extends Error {
	constructor() {
		super("Mailbox access was revoked");
		this.name = "AiSearchInterpreterAccessRevokedError";
	}
}

export interface AiSearchInterpreterRuntimeDependencies {
	env: Env;
	model: string;
	now(): number;
	canAccess(): Promise<boolean>;
	readCatalog(): Promise<unknown>;
}

export type RunAiSearchInterpreterInput = { actorUserId: string; mailboxId: string; request: unknown };

export async function runAiSearchInterpreter(
	deps: AiSearchInterpreterRuntimeDependencies, input: RunAiSearchInterpreterInput,
): Promise<AiSearchInterpreterResponse> {
	const request = parseAiSearchInterpreterRequest(input.request);
	const read = async () => {
		if (!await deps.canAccess()) throw new AiSearchInterpreterAccessRevokedError();
		const snapshot = await snapshotAiSearchCatalog(await deps.readCatalog());
		if (!await deps.canAccess()) throw new AiSearchInterpreterAccessRevokedError();
		return snapshot;
	};
	const snapshot = await read();
	const localDate = localDateForTimezone(deps.now(), request.timezone);
	const [policy, data] = buildAiSearchInterpreterModelMessages({
		intent: request.intent, timezone: request.timezone,
		localDate,
		catalog: snapshot.catalog,
	});
	class CatalogChanged extends Error {}
	const check = async () => {
		if ((await read()).fingerprint !== snapshot.fingerprint) throw new CatalogChanged();
	};
	let cached = false;
	try {
		const value = await runAiFrame(deps.env, {
			feature: AI_SEARCH_INTERPRETER_AI_CONFIG.feature,
			actorUserId: input.actorUserId.trim(), mailboxId: input.mailboxId.trim().toLowerCase(),
		}, {
			prompt: policy!.content, pack: data!.content, model: deps.model,
			maxTokens: AI_SEARCH_INTERPRETER_AI_CONFIG.maxTokens,
			onStart: check,
			onResult: (_at, fromCache) => { cached = fromCache; },
			checkCurrent: check,
			canRetry: (error) => !(error instanceof CatalogChanged || error instanceof AiSearchInterpreterAccessRevokedError),
			decode: (raw) => {
				const parsed = parseAiSearchInterpreterModelOutput(JSON.stringify(raw), snapshot.catalog);
				return validateSearchInterpretation(parsed, { intent: request.intent, localDate, catalog: snapshot.catalog });
			},
		});
		await check();
		return value?.state === "generated" && cached ? { ...value, state: "cached" } : value ?? { state: "unsupported" };
	} catch (error) {
		if (error instanceof CatalogChanged) return { state: "stale" };
		if (error instanceof AiPaused) return { state: "budget_paused" };
		throw error;
	}
}

type CatalogStub = { getAiSearchInterpreterCatalog(): Promise<unknown> };

export function createAiSearchInterpreterRuntime(
	env: Env, input: { stub: unknown; actorUserId: string; mailboxId: string },
): AiSearchInterpreterRuntimeDependencies {
	return {
		env, model: resolveAiCostControlConfig(env).cheapModel, now: Date.now,
		canAccess: () => mailboxAccess(env).canAccessMailbox(input.actorUserId, input.mailboxId),
		readCatalog: () => (input.stub as CatalogStub).getAiSearchInterpreterCatalog(),
	};
}
