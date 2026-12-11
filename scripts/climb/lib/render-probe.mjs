// Runs in the iframe's Playwright execution context, including main's
// opaque-origin sandbox. It never uses the reader's postMessage or telemetry.
export function probeFrame({ width, height, backdrop }) {
	const body = document.body;
	if (!body) return null;
	const root = document.querySelector("#mail-root");
	const viewport = document.documentElement;
	const styles = new Map();
	const style = (element) => {
		if (!styles.has(element)) styles.set(element, getComputedStyle(element));
		return styles.get(element);
	};
	const visibility = new Map();
	function visible(element) {
		if (!element) return true;
		if (!visibility.has(element)) {
			const css = style(element);
			// What a closed <details> folds away is unseen; WebKit still gives it boxes and calls it visible.
			const folded = element.parentElement?.closest("details:not([open])");
			if (folded && element.closest("summary")?.parentElement !== folded) visibility.set(element, false);
			else visibility.set(element, element.checkVisibility
				? element.checkVisibility({ opacityProperty: true, visibilityProperty: true }) && css.visibility === "visible"
				: css.display !== "none" && css.visibility === "visible" && Number(css.opacity) > 0 &&
					css.contentVisibility !== "hidden" && visible(element.parentElement));
		}
		return visibility.get(element);
	}
	// What a sender's own scrolling or clipping box holds is the sender's layout, not overflow of the frame.
	const container = root ?? body;
	const clips = new Map();
	function clipped(element, axis) {
		const key = `${axis}`;
		if (!element || element === container || !container.contains(element)) return false;
		let entry = clips.get(element);
		if (!entry) clips.set(element, entry = {});
		if (!(key in entry)) {
			const css = style(element);
			entry[key] = (axis === "x" ? css.overflowX : css.overflowY) !== "visible" || clipped(element.parentElement, axis);
		}
		return entry[key];
	}
	const zooms = new Map();
	function zoom(element) {
		if (!element) return 1;
		if (!zooms.has(element)) {
			const value = parseFloat(style(element).zoom);
			zooms.set(element, zoom(element.parentElement) * (Number.isFinite(value) ? value : 1));
		}
		return zooms.get(element);
	}
	const canvas = document.createElement("canvas");
	canvas.width = canvas.height = 1;
	const ctx = canvas.getContext("2d", { willReadFrequently: true });
	const colors = new Map();
	function color(value) {
		if (!colors.has(value)) {
			ctx.clearRect(0, 0, 1, 1);
			ctx.fillStyle = value;
			ctx.fillRect(0, 0, 1, 1);
			const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
			colors.set(value, [r / 255, g / 255, b / 255, a / 255]);
		}
		return colors.get(value);
	}
	function over(fg, bg) {
		return [0, 1, 2].map((i) => fg[i] * fg[3] + bg[i] * (1 - fg[3])).concat(1);
	}
	function luminance(rgb) {
		const [r, g, b] = rgb.map((v) => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
		return 0.2126 * r + 0.7152 * g + 0.0722 * b;
	}
	const backgrounds = new Map();
	function background(element) {
		if (!element) return color(backdrop);
		if (!backgrounds.has(element)) {
			const css = style(element);
			const solid = color(css.backgroundColor);
			backgrounds.set(element, css.backgroundImage !== "none" ? null : solid[3] === 1
				? solid : (() => {
					const parent = background(element.parentElement);
					return parent ? over(solid, parent) : null;
				})());
		}
		return backgrounds.get(element);
	}

	let bottom = 0;
	let sideways = Math.max(0, viewport.scrollWidth - viewport.clientWidth);
	function extent(rect, holder) {
		if (!rect.width || !rect.height) return;
		if (!clipped(holder, "y")) bottom = Math.max(bottom, rect.bottom + scrollY);
		if (!clipped(holder, "x")) sideways = Math.max(sideways, -rect.left, rect.right - width);
	}
	const inFrame = (rect) => rect.width > 0 && rect.height > 0 && rect.right > 0 &&
		rect.left < width && rect.bottom > 0 && rect.top < height;
	// Text a sender's clipping box hides (a zero-height preheader, a scrolled-away code line) is not on screen.
	function shown(rect, element) {
		for (let box = element; box && box !== container && container.contains(box); box = box.parentElement) {
			const css = style(box);
			if (css.overflowX === "visible" && css.overflowY === "visible") continue;
			const clip = box.getBoundingClientRect();
			if ((css.overflowX !== "visible" && (rect.right <= clip.left || rect.left >= clip.right)) ||
				(css.overflowY !== "visible" && (rect.bottom <= clip.top || rect.top >= clip.bottom))) return false;
		}
		return true;
	}
	// An inline box is measured by what it holds: its own rect can be an engine's anonymous wrapper around a block child.
	for (const element of body.querySelectorAll("*")) {
		if (visible(element) && style(element).display !== "inline") extent(element.getBoundingClientRect(), element.parentElement);
	}
	for (const element of [body, root].filter(Boolean)) {
		const box = element.getBoundingClientRect();
		const content = element.scrollHeight * zoom(element);
		// Scroll metrics on a short body can be padded to the viewport.
		if (element === root || content > height + 1) bottom = Math.max(bottom, box.top + scrollY + content);
		extent(box);
	}

	// Contrast is ours to answer for when we chose the colours: the text keeps the frame's own colour, or sits on the
	// frame's own canvas when that canvas is not the white sheet mail is designed for. A sender's colours on its own
	// background, or on the white card, are the sender's design and are counted apart.
	const page = document.documentElement;
	const ourColor = style(page).color;
	const pageCanvas = background(page);
	const whiteCanvas = !!pageCanvas && luminance(pageCanvas) > 0.9;
	const pageBackground = style(page).backgroundColor;
	const senderBackgrounds = new Map();
	function senderBackground(element) {
		if (!element || element === page) return false;
		if (!senderBackgrounds.has(element)) {
			const css = style(element);
			const own = css.backgroundImage !== "none" || (color(css.backgroundColor)[3] > 0 &&
				!(element === body && css.backgroundColor === pageBackground));
			senderBackgrounds.set(element, own || senderBackground(element.parentElement));
		}
		return senderBackgrounds.get(element);
	}
	let senderMinimumContrast = null;
	let minimumFont = null;
	let senderMinimumFont = null;
	let minimumContrast = null;
	let unknownContrast = 0;
	let laidOutText = false;
	let text = "";
	const range = document.createRange();
	function wordRects(node) {
		const word = document.createRange();
		return Array.from(node.textContent.matchAll(/\S+/g)).flatMap((match) => {
			word.setStart(node, match.index);
			word.setEnd(node, match.index + match[0].length);
			return Array.from(word.getClientRects());
		});
	}
	const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
	for (let node = walker.nextNode(); node; node = walker.nextNode()) {
		const element = node.parentElement;
		const value = node.textContent.trim();
		// Text loose in a closed <details> sits in its folded part, not on screen.
		if (!value || !visible(element) || element.matches("details:not([open])") || element.closest("script, style, template, title, noscript")) continue;
		range.selectNodeContents(node);
		const rects = Array.from(range.getClientRects());
		// Spaces a pre-wrap line hangs past its edge draw nothing; when a node spills, measure its words.
		const spill = rects.some((rect) => rect.right > width + 1 || rect.left < -1);
		for (const rect of spill ? wordRects(node) : rects) extent(rect, element);
		if (rects.some((rect) => rect.width > 0 && rect.height > 0)) laidOutText = true;
		if (!rects.some((rect) => inFrame(rect) && shown(rect, element))) continue;
		text += node.textContent + " ";
		const css = style(element);
		const scale = zoom(element);
		const size = parseFloat(css.fontSize) * scale;
		// Text the viewer scaled down is the viewer's to answer for; a sender's own small print at full size is theirs.
		if (scale < 0.999) minimumFont = Math.min(minimumFont ?? Infinity, size);
		else senderMinimumFont = Math.min(senderMinimumFont ?? Infinity, size);
		const bg = background(element);
		if (!bg) {
			unknownContrast++;
			continue;
		}
		const light = luminance(over(color(css.color), bg)) + 0.05;
		const dark = luminance(bg) + 0.05;
		const ratio = Math.max(light, dark) / Math.min(light, dark);
		if (!senderBackground(element) && (css.color === ourColor || !whiteCanvas)) minimumContrast = Math.min(minimumContrast ?? Infinity, ratio);
		else senderMinimumContrast = Math.min(senderMinimumContrast ?? Infinity, ratio);
	}

	let broken = 0;
	let pending = 0;
	let drawnImages = 0;
	for (const img of document.images) {
		if (!visible(img) || !(img.currentSrc || img.getAttribute("src") || img.getAttribute("srcset") || img.hasAttribute("data-mail-cid"))) continue;
		if (!img.complete) pending++;
		else if (!img.naturalWidth) broken++;
		else if (inFrame(img.getBoundingClientRect())) drawnImages++;
	}
	const missingNotes = [...document.querySelectorAll(".mail-image-missing")].filter(visible).length;
	const literals = text.match(/&(?:[a-z][a-z\d]{1,30}|#\d+|#x[\da-f]+);|<\/?(?:div|p|br|span|table|tr|td|a|html|body|style|strong|em|img|blockquote|ul|ol|li)(?:\s[^<>]*?)?\s*\/?>/gi) ?? [];
	return {
		bottom, sideways, drawnImages, laidOutText, visibleText: text.replace(/[\u200B-\u200F\u2060\uFEFF]/g, "").trim().length,
		minimumFont, senderMinimumFont, minimumContrast, senderMinimumContrast, unknownContrast, broken: broken + missingNotes, pending,
		markup: literals.length, literals: [...new Set(literals)].slice(0, 20),
	};
}

export function probeParent(iframe) {
	const viewport = document.documentElement;
	const box = iframe?.getBoundingClientRect();
	let backdrop = "white";
	for (let element = iframe?.parentElement; element; element = element.parentElement) {
		const color = getComputedStyle(element).backgroundColor;
		if (color !== "transparent" && color !== "rgba(0, 0, 0, 0)") {
			backdrop = color;
			break;
		}
	}
	return {
		width: iframe?.clientWidth ?? 0,
		height: iframe?.clientHeight ?? 0,
		displayed: !!box?.width && getComputedStyle(iframe).display !== "none",
		sideways: Math.max(0, viewport.scrollWidth - viewport.clientWidth, document.body.scrollWidth - viewport.clientWidth),
		backdrop,
		appMode: viewport.dataset.mode ?? null,
		colorScheme: matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light",
	};
}
