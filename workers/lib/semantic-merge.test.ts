import assert from "node:assert/strict";
import test from "node:test";
import { mergeSearchRanks } from "./semantic-merge.ts";

test("search boosts agreement, keeps file evidence, and emits each conversation once", () => {
	const lexical = [{ id: "a" }, { id: "b" }, { id: "b" }];
	const semantic = [{ id: "c", file: "quote.pdf" }, { id: "b", file: "contract.pdf" }, { id: "b", file: "duplicate.pdf" }];
	const ranked = mergeSearchRanks(lexical, semantic, { lexical: (x) => x.id, semantic: (x) => x.id });
	assert.deepEqual(ranked, [
		{ lexical: lexical[1], semantic: semantic[1] },
		{ lexical: lexical[0] },
		{ semantic: semantic[0] },
	]);
});
