import { RELATIONSHIP_BRIEF_LIMITS, validateRelationshipBriefResponse, type RelationshipBriefResponse } from "../../shared/relationship-brief.ts";
import type { Env } from "../types.ts";
import { runAiFrame } from "./ai/frame.ts";
import { AiPaused } from "./ai/usage.ts";
import { resolveAiCostControlConfig } from "./ai-cost-control.ts";
import { mailboxAccess } from "./mailbox-access.ts";
import {
	buildRelationshipBriefModelMessages,
	fingerprintRelationshipBriefInput,
	normalizeRelationshipBriefInput,
	parseRelationshipBriefOutput,
	RELATIONSHIP_BRIEF_AI_CONFIG,
} from "./relationship-brief.ts";
import type { RelationshipBriefEvidenceProjection } from "./relationship-brief-evidence.ts";

export class RelationshipBriefAccessRevokedError extends Error {
	constructor() {
		super("Mailbox access was revoked");
		this.name = "RelationshipBriefAccessRevokedError";
	}
}
type Projection = RelationshipBriefEvidenceProjection | { state: "building"; processedMessages: number; retryAfterMs: number };
export type RelationshipBriefRuntimeDependencies = {
	env: Env;
	model: string;
	canAccess(): Promise<boolean>;
	readProjection(): Promise<Projection>;
};
export type RunRelationshipBriefInput = { actorUserId: string; mailboxId: string; personId: string; refresh: boolean };

export async function runRelationshipBrief(deps: RelationshipBriefRuntimeDependencies, input: RunRelationshipBriefInput): Promise<RelationshipBriefResponse> {
	const read = async () => {
		if (!await deps.canAccess()) throw new RelationshipBriefAccessRevokedError();
		const projection = await deps.readProjection();
		if (!await deps.canAccess()) throw new RelationshipBriefAccessRevokedError();
		return projection;
	};
	const projection = await read();
	const { retryAfterMs } = RELATIONSHIP_BRIEF_LIMITS;
	if (projection.state === "building") return { state: "preparing", retryAfterMs: projection.retryAfterMs };
	if (projection.state === "not_found") return { state: "unavailable" };
	const snapshot = normalizeRelationshipBriefInput(projection);
	const fingerprint = await fingerprintRelationshipBriefInput(snapshot);
	const [prompt, pack] = buildRelationshipBriefModelMessages(snapshot);
	class SnapshotChanged extends Error {}
	const check = async () => {
		const current = await read();
		if (current.state !== "ready" || await fingerprintRelationshipBriefInput(normalizeRelationshipBriefInput(current)) !== fingerprint) throw new SnapshotChanged();
	};
	let generated = false;
	let generatedAt = "";
	try {
		const brief = await runAiFrame(deps.env, {
			feature: RELATIONSHIP_BRIEF_AI_CONFIG.feature, mailboxId: input.mailboxId, actorUserId: input.actorUserId,
		}, {
			prompt: prompt!.content, pack: pack!.content, model: deps.model,
			maxTokens: RELATIONSHIP_BRIEF_AI_CONFIG.maxTokens, fresh: input.refresh, timeout: 24_000,
			onStart: check,
			onResult: (at, cached) => { generatedAt = at; generated = !cached; },
			checkCurrent: check,
			canRetry: (error) => !(error instanceof SnapshotChanged || error instanceof RelationshipBriefAccessRevokedError),
			decode: (raw) => parseRelationshipBriefOutput(JSON.stringify(raw), snapshot).brief,
		});
		await check();
		return brief ? validateRelationshipBriefResponse({
			state: generated ? "generated" : "cached", fingerprint, brief, generatedAt,
		}) : { state: "unavailable" };
	} catch (error) {
		if (error instanceof SnapshotChanged) return { state: "stale", retryAfterMs };
		if (error instanceof AiPaused) return { state: "budget_paused", reason: "admin_review_required" };
		throw error;
	}
}

type RelationshipBriefStub = { getRelationshipBriefEvidence(mailbox: string, person: string): Promise<Projection> };
export function createRelationshipBriefRuntime(
	env: Env, input: { stub: unknown; actorUserId: string; mailboxId: string; personId: string },
): RelationshipBriefRuntimeDependencies {
	return {
		env, model: resolveAiCostControlConfig(env).cheapModel,
		canAccess: () => mailboxAccess(env).canAccessMailbox(input.actorUserId, input.mailboxId),
		readProjection: () => (input.stub as RelationshipBriefStub).getRelationshipBriefEvidence(input.mailboxId, input.personId),
	};
}
