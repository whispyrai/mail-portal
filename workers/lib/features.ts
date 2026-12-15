// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0
//
import { resolveBrand, type Brand } from "../routes/brand.ts";
import type { Env } from "../types.ts";

export function isQuizEnabled(features: readonly string[] | undefined, brand: Brand): boolean {
	return brand === "whispyr" && (features?.includes("quiz") ?? false);
}

export const quizFeatureOn = (env: Env) => isQuizEnabled(env.FEATURES, resolveBrand(env.BRAND).id);

/** Semantic evidence search is opt-in. */
export function isSemanticSearchEnabled(
	features: readonly string[] | undefined,
	_brand: Brand,
): boolean {
	return features?.includes("semantic_search") ?? false;
}
