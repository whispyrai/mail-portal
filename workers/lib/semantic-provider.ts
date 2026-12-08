import { AiPaused, costedCached } from "./ai/usage.ts";
import { recordVectorize } from "./ai/projection.ts";
import {
	SemanticIndexDeferredError,
	type SemanticIndexRuntimeProvider,
} from "./semantic-index-runtime.ts";
import { SEMANTIC_EMBEDDING_MODEL } from "./semantic-search.ts";
import type { Env } from "../types.ts";

export type SemanticEmbeddingFeature =
	| "semantic_message_index"
	| "semantic_attachment_index"
	| "semantic_query_embedding";

function embeddingInputBytes(texts: readonly string[]): number {
	return texts.reduce(
		(total, value) => total + new TextEncoder().encode(value).byteLength,
		0,
	);
}

function embeddingMatrix(value: unknown, expectedRows: number): number[][] {
	if (!value || typeof value !== "object" || !("data" in value) || !Array.isArray(value.data)) {
		throw new Error("Semantic embedding provider returned an invalid response");
	}
	const matrix: number[][] = [];
	for (const row of value.data) {
		if (!Array.isArray(row) || row.length === 0 || row.some((item) => typeof item !== "number" || !Number.isFinite(item))) {
			throw new Error("Semantic embedding provider returned an invalid vector");
		}
		matrix.push(row);
	}
	if (matrix.length !== expectedRows) {
		throw new Error("Semantic embedding provider returned an unexpected vector count");
	}
	const dimension = matrix[0]?.length ?? 0;
	if (matrix.some((row) => row.length !== dimension)) {
		throw new Error("Semantic embedding provider returned inconsistent dimensions");
	}
	return matrix;
}

export function createSemanticEmbeddingRunner(
	env: Env,
	identity: {
		feature: SemanticEmbeddingFeature;
		actorUserId?: string;
		mailboxId?: string;
	},
) {
	return async (texts: string[]) => {
		if (!texts.length) return [];
		try {
			return await costedCached(env, {
				...identity, model: SEMANTIC_EMBEDDING_MODEL, key: texts,
				inputTokens: embeddingInputBytes(texts), maxOutputTokens: 0,
				run: () => env.AI.run(SEMANTIC_EMBEDDING_MODEL, { text: texts }),
				decode: (raw) => embeddingMatrix(raw, texts.length),
			});
		} catch (error) {
			if (error instanceof AiPaused) throw new SemanticIndexDeferredError();
			throw error;
		}
	};
}

export function createSemanticIndexProvider(
	env: Env,
	mailboxId: string,
): SemanticIndexRuntimeProvider {
	const index = env.SEMANTIC_INDEX;
	if (!index) throw new Error("Semantic Vectorize binding is unavailable");
	const messageEmbed = createSemanticEmbeddingRunner(env, {
		feature: "semantic_message_index",
		mailboxId,
	});
	const attachmentEmbed = createSemanticEmbeddingRunner(env, {
		feature: "semantic_attachment_index",
		mailboxId,
	});
	return {
		embed: (texts, feature) => feature === "semantic_attachment_index"
			? attachmentEmbed(texts)
			: messageEmbed(texts),
		upsert: async (vectors) => {
			const result = await index.upsert(vectors);
			await recordVectorize(env, "vectorize_upsert", vectors.length, mailboxId);
			return result;
		},
		deleteByIds: (ids) => index.deleteByIds(ids),
		getByIds: async (ids) => (await index.getByIds(ids)).map((vector) => ({
			id: vector.id,
		})),
	};
}
