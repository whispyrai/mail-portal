export type SearchRanked<T, S> = { lexical?: T; semantic?: S };

export function mergeSearchRanks<T, S>(
	lexical: T[], semantic: S[],
	keys: { lexical(hit: T): string; semantic(hit: S): string },
): Array<SearchRanked<T, S>> {
	const entries = new Map<string, { row: SearchRanked<T, S>; score: number }>();
	lexical.forEach((hit, rank) => {
		const key = keys.lexical(hit);
		if (!entries.has(key)) entries.set(key, { row: { lexical: hit }, score: 1 / (50 + rank) });
	});
	const seen = new Set<string>();
	semantic.forEach((hit, rank) => {
		const key = keys.semantic(hit);
		if (seen.has(key)) return;
		seen.add(key);
		const entry = entries.get(key);
		const score = 1 / (50 + rank);
		if (entry) {
			entry.row.semantic = hit;
			entry.score += score;
		} else {
			entries.set(key, { row: { semantic: hit }, score });
		}
	});
	return [...entries.values()].sort((a, b) => b.score - a.score).map(({ row }) => row);
}
