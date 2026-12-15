import { useMemo, useRef } from "react";

/**
 * Rows keep the places a person saw them in while the list stays open, so a send or a new label never moves the row
 * under the cursor. A row new to the list (new mail, the next page) takes the place the list gives it; the rows
 * already seen fill the remaining places in the order they were seen. A new `key` (another tab or folder) starts afresh.
 */
export function useSteadyOrder<T>(rows: T[], idOf: (row: T) => string, key: string): T[] {
	const seen = useRef({ key, places: new Map<string, number>() });
	return useMemo(() => {
		if (seen.current.key !== key) seen.current = { key, places: new Map() };
		const steady = keepPlaces(rows, idOf, seen.current.places);
		seen.current.places = new Map(steady.map((row, index) => [idOf(row), index]));
		return steady;
	}, [rows, idOf, key]);
}

export function keepPlaces<T>(rows: T[], idOf: (row: T) => string, places: ReadonlyMap<string, number>): T[] {
	const kept = rows.filter((row) => places.has(idOf(row))).sort((a, b) => places.get(idOf(a))! - places.get(idOf(b))!);
	let next = 0;
	return rows.map((row) => (places.has(idOf(row)) ? kept[next++]! : row));
}
