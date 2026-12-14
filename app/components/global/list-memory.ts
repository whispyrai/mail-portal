import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { useLocation, useParams } from "react-router";
import { holdPlace } from "~/lib/hold-place";
import { listKey } from "./list-conversation";

/**
 * Where a list was left: how far down it was scrolled and which of its groups were open, per list (its path and query,
 * without the selection) for the life of the tab. Back from a conversation, a closed conversation and a return from
 * another list all find the list as it was. The one scroll memory: the app's lists scroll inside their own pane, never
 * the window.
 */
type Place = { top: number; state: Record<string, unknown> };
const places = new Map<string, Place>();
const placeOf = (key: string) => {
	let place = places.get(key);
	if (!place) places.set(key, (place = { top: 0, state: {} }));
	return place;
};

/** Keys that scroll a list: a person moving it themselves ends a restore that is still waiting for rows. */
const SCROLL_KEYS = new Set(["PageUp", "PageDown", "ArrowUp", "ArrowDown", "Home", "End", " "]);

/**
 * Keeps the list in `scroller` where it was left. Its place is saved as the person scrolls it (only while it is on
 * screen: a list hidden behind a conversation on a phone empties, and that is not a place). It is put back when the list
 * is shown again, for a new list, and on Back; rows that are still loading are waited for by measuring the content as it
 * grows, never by time, until the place is reached or the person scrolls.
 */
export function useListPlace(scroller: RefObject<HTMLElement | null>, content: RefObject<HTMLElement | null>) {
	const { pathname, search } = useLocation();
	const { conversationId } = useParams();
	const key = listKey(pathname, search);

	useEffect(() => {
		const list = scroller.current;
		if (!list) return;
		const save = () => {
			if (list.hasAttribute("data-holding") || list.checkVisibility?.({ visibilityProperty: true }) === false) return;
			placeOf(key).top = list.scrollTop;
		};
		list.addEventListener("scroll", save, { passive: true });
		return () => list.removeEventListener("scroll", save);
	}, [key, scroller]);

	useLayoutEffect(() => {
		const list = scroller.current;
		const rows = content.current;
		if (!list || !rows || conversationId && list.checkVisibility?.({ visibilityProperty: true }) === false) return;
		const top = places.get(key)?.top ?? 0;
		return holdPlace(list, rows, () => {
			list.scrollTop = top;
			return Math.abs(list.scrollTop - top) <= 1;
		}, (key) => SCROLL_KEYS.has(key));
	}, [key, conversationId, scroller, content]);
}

/**
 * A list's own state that Back must find as it was (a sender line opened, New Senders folded out): kept with the
 * list's place, so it outlives the page that drew it.
 */
export function useListState<T>(name: string, initial: T) {
	const { pathname, search } = useLocation();
	const key = listKey(pathname, search);
	const keyRef = useRef(key);
	keyRef.current = key;
	const read = (from: string) => (name in placeOf(from).state ? placeOf(from).state[name] as T : initial);
	const [held, setHeld] = useState(() => ({ key, value: read(key) }));
	if (held.key !== key) setHeld({ key, value: read(key) });
	const set = useCallback((next: T | ((current: T) => T)) => setHeld((current) => {
		const at = keyRef.current;
		const resolved = typeof next === "function" ? (next as (current: T) => T)(current.key === at ? current.value : read(at)) : next;
		placeOf(at).state[name] = resolved;
		return { key: at, value: resolved };
	}), [name]);
	return [held.key === key ? held.value : read(key), set] as const;
}
