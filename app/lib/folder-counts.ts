import { useSyncExternalStore } from "react";

type Delta = { folder: string; count: number };
const pending = new Map<string, Set<Delta[]>>();
const listeners = new Set<() => void>();
let revision = 0;
const notify = () => { revision++; listeners.forEach((listen) => listen()); };

export function holdFolderCounts(mailbox: string, changes: Delta[]) {
	const own = pending.get(mailbox) ?? new Set();
	own.add(changes);
	pending.set(mailbox, own);
	notify();
	return () => {
		own.delete(changes);
		if (!own.size) pending.delete(mailbox);
		notify();
	};
}

export function useFolderDeltas(mailbox: string | undefined) {
	useSyncExternalStore((listener) => {
		listeners.add(listener);
		return () => listeners.delete(listener);
	}, () => revision, () => 0);
	const deltas = new Map<string, number>();
	for (const batch of pending.get(mailbox ?? "") ?? []) {
		for (const { folder, count } of batch) deltas.set(folder, (deltas.get(folder) ?? 0) + count);
	}
	return deltas;
}
