type Page<T> = { emails: T[]; totalCount: number };

/** A folder count covers every page. Count each optimistically hidden row once. */
export function projectEmailList<T extends { id: string }>(pages: Page<T>[], project: (row: T) => T | null): Page<T>[] {
	const hidden = new Set<string>();
	const rows = pages.map((page) => page.emails.flatMap((row) => {
		const next = project(row);
		if (next) return [next];
		hidden.add(row.id);
		return [];
	}));
	return pages.map((page, index) => ({ emails: rows[index], totalCount: Math.max(0, page.totalCount - hidden.size) }));
}
