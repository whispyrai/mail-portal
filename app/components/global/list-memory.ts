import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import { useLocation, useParams } from "react-router";
import { holdPlace } from "~/lib/hold-place";
import { listKey } from "./list-conversation";

/**
 * Where a list was left: how far down it was scrolled, per list (its path and query, without the selection) for the life of the tab. Back from a conversation, a closed conversation and a return from
 * another list all find the list as it was. The one scroll memory: the app's lists scroll inside their own pane, never
 * the window.
 */
const places = new Map<string, number>();

/** Keys that scroll a list: a person moving it themselves ends a restore that is still waiting for rows. */
const SCROLL_KEYS = new Set(["PageUp", "PageDown", "ArrowUp", "ArrowDown", "Home", "End", " "]);

/**
 * Keeps the list in `scroller` where it was left. Its place is saved as the person scrolls it (only while it is on
 * screen: a list hidden behind a conversation on a phone empties, and that is not a place). It is put back when the list
 * is shown again, for a new list, and on Back; rows that are still loading are waited for by measuring the content as it
 * grows, never by time, until the place is reached or the person scrolls. Rows grow in the narrower list beside an open
 * conversation: the one just opened stays where it was pressed, and that is not a place either, so closing finds the list
 * as it was. The open conversation's row comes into view once, when it is opened or when its row first arrives; from
 * then on, or once the person scrolls, the list is theirs.
 */
export function useListPlace(scroller: RefObject<HTMLElement | null>, content: RefObject<HTMLElement | null>) {
	const { pathname, search } = useLocation();
	const { mailboxId, conversationId } = useParams();
	const key = listKey(pathname, search);
	const opened = Boolean(conversationId);
	const open = opened ? `${key}\n${mailboxId}/${conversationId}` : null;
	const shown = useRef<string | null>(null);
	const latest = useRef(open);
	latest.current = open;
	const hold = useRef<(() => void) | null>(null);
	const pressed = useRef<{ row: Element; y: number } | null>(null);
	const revealed = useRef<number | null>(null);

	useEffect(() => {
		const list = scroller.current;
		if (!list) return;
		const save = () => {
			if (list.scrollTop === revealed.current || list.hasAttribute("data-holding") || list.checkVisibility?.({ visibilityProperty: true }) === false) return;
			places.set(key, list.scrollTop);
		};
		const press = ({ target }: MouseEvent) => {
			const row = (target as Element).closest("[data-email-id]");
			pressed.current = row && { row, y: row.getBoundingClientRect().y };
		};
		const theirs = (event: Event) => { if (!(event instanceof KeyboardEvent) || SCROLL_KEYS.has(event.key)) shown.current = latest.current; };
		list.addEventListener("scroll", save, { passive: true });
		list.addEventListener("click", press, { capture: true });
		for (const event of ["wheel", "touchmove", "pointerdown", "keydown"]) list.addEventListener(event, theirs, { passive: true });
		return () => {
			for (const event of ["wheel", "touchmove", "pointerdown", "keydown"]) list.removeEventListener(event, theirs);
			list.removeEventListener("scroll", save);
			list.removeEventListener("click", press, { capture: true });
		};
	}, [key, scroller]);

	useLayoutEffect(() => {
		const list = scroller.current;
		const rows = content.current;
		if (!list || !rows || opened && list.checkVisibility?.({ visibilityProperty: true }) === false) return;
		const top = places.get(key) ?? 0;
		revealed.current = null;
		return hold.current = holdPlace(list, rows, () => {
			list.scrollTop = top;
			return Math.abs(list.scrollTop - top) <= 1;
		}, (key) => SCROLL_KEYS.has(key));
	}, [key, opened, scroller, content]);

	useLayoutEffect(() => {
		const list = scroller.current;
		if (!open) shown.current = null;
		if (!list || !open || shown.current === open || list.checkVisibility?.({ visibilityProperty: true }) === false) return;
		const row = content.current?.querySelector("[aria-current]");
		if (!row) return;
		shown.current = open;
		hold.current?.();
		if (pressed.current?.row === row) list.scrollTop += row.getBoundingClientRect().y - pressed.current.y;
		pressed.current = null;
		row.scrollIntoView({ block: "nearest" });
		revealed.current = list.scrollTop === (places.get(key) ?? 0) ? null : list.scrollTop;
	});
}
