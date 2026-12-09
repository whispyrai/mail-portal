// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0
//
import type { Brand } from "../routes/brand";

/** Semantic evidence search is opt-in. */
export function isSemanticSearchEnabled(
	features: readonly string[] | undefined,
	_brand: Brand,
): boolean {
	return features?.includes("semantic_search") ?? false;
}
