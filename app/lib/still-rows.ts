// A toast takes its height from the list above it. When it leaves while the list sits at its end, the browser pulls
// every row down under the pointer, so a click meant for one row lands on the row above. A spacer of the height given
// back holds the rows still, and goes once it is scrolled out of view. Returns the release for a React ref callback.
export function holdRowsStill(list: HTMLElement) {
	let height = list.clientHeight;
	let top = list.scrollTop;
	let spacer = 0;
	const hold = (px: number) => {
		spacer = px;
		list.style.paddingBottom = px ? `${px}px` : "";
	};
	const scrolled = () => {
		top = list.scrollTop;
		if (spacer && top + list.clientHeight <= list.scrollHeight - spacer) hold(0);
	};
	const resized = new ResizeObserver(() => {
		const grew = list.clientHeight > height;
		height = list.clientHeight;
		if (grew && list.scrollTop < top) {
			hold(spacer + top - list.scrollTop);
			list.scrollTop = top;
		}
	});
	list.addEventListener("scroll", scrolled, { passive: true });
	resized.observe(list);
	return () => {
		list.removeEventListener("scroll", scrolled);
		resized.disconnect();
	};
}
