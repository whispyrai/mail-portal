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
			visibility.set(element, css.display !== "none" && css.visibility === "visible" &&
				Number(css.opacity) > 0 && css.contentVisibility !== "hidden" && visible(element.parentElement));
		}
		return visibility.get(element);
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
	function extent(rect) {
		if (!rect.width || !rect.height) return;
		bottom = Math.max(bottom, rect.bottom + scrollY);
		sideways = Math.max(sideways, -rect.left, rect.right - width);
	}
	const inFrame = (rect) => rect.width > 0 && rect.height > 0 && rect.right > 0 &&
		rect.left < width && rect.bottom > 0 && rect.top < height;
	for (const element of body.querySelectorAll("*")) {
		if (visible(element)) extent(element.getBoundingClientRect());
	}
	for (const element of [body, root].filter(Boolean)) {
		const box = element.getBoundingClientRect();
		const content = element.scrollHeight * zoom(element);
		// Scroll metrics on a short body can be padded to the viewport.
		if (element === root || content > height + 1) bottom = Math.max(bottom, box.top + scrollY + content);
		extent(box);
	}

	let minimumFont = null;
	let minimumContrast = null;
	let unknownContrast = 0;
	let laidOutText = false;
	let text = "";
	const range = document.createRange();
	const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
	for (let node = walker.nextNode(); node; node = walker.nextNode()) {
		const element = node.parentElement;
		const value = node.textContent.trim();
		if (!value || !visible(element) || element.closest("script, style, template, title, noscript")) continue;
		range.selectNodeContents(node);
		const rects = Array.from(range.getClientRects());
		rects.forEach(extent);
		if (rects.some((rect) => rect.width > 0 && rect.height > 0)) laidOutText = true;
		if (!rects.some(inFrame)) continue;
		text += node.textContent + " ";
		const css = style(element);
		minimumFont = Math.min(minimumFont ?? Infinity, parseFloat(css.fontSize) * zoom(element));
		const bg = background(element);
		if (!bg) {
			unknownContrast++;
			continue;
		}
		const light = luminance(over(color(css.color), bg)) + 0.05;
		const dark = luminance(bg) + 0.05;
		minimumContrast = Math.min(minimumContrast ?? Infinity, Math.max(light, dark) / Math.min(light, dark));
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
	return {
		bottom, sideways, drawnImages, laidOutText, visibleText: text.replace(/[\u200B-\u200F\u2060\uFEFF]/g, "").trim().length,
		minimumFont, minimumContrast, unknownContrast, broken: broken + missingNotes, pending,
		markup: (text.match(/&(?:[a-z][a-z\d]{1,30}|#\d+|#x[\da-f]+);|<\/?(?:div|p|br|span|table|tr|td|a|html|body|style|strong|em|img|blockquote|ul|ol|li)(?:\s[^<>]*?)?\s*\/?>/gi) ?? []).length,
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
