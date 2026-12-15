/**
 * The one way late content is followed: `place` runs now and again each time `content` changes size, until it reports
 * the place reached or the person moves `pane` themselves (wheel, touch, a press, a key `stopsOn` names). Placement
 * waits on measured layout, never on time. While it holds, the pane carries `data-holding`. Returns the release.
 */
export function holdPlace(
	pane: HTMLElement,
	content: Element,
	place: () => boolean,
	stopsOn: (key: string) => boolean,
): () => void {
	const controller = new AbortController();
	const observer = new ResizeObserver(() => {
		if (place()) release();
	});
	function release() {
		observer.disconnect();
		controller.abort();
		pane.removeAttribute("data-holding");
	}
	for (const event of ["wheel", "touchmove", "pointerdown"] as const) {
		pane.addEventListener(event, release, { passive: true, signal: controller.signal });
	}
	pane.addEventListener("keydown", (event) => { if (stopsOn(event.key)) release(); }, { signal: controller.signal });
	pane.setAttribute("data-holding", "");
	observer.observe(content);
	if (place()) release();
	return release;
}
