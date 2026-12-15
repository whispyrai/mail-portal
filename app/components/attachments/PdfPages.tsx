import type { PDFDocumentLoadingTask, PDFDocumentProxy, RenderTask } from "pdfjs-dist";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

/** iOS refuses a canvas over about 16.7 million pixels; a page zoomed in stays under that, a little softer instead. */
const MAX_CANVAS_PIXELS = 16_000_000;
const MAX_ZOOM = 4;
const GAP = 8;

type Pinch = { distance: number; x: number; y: number; scale: number; dx: number; dy: number };
type Size = { width: number; height: number };

// Only a browser draws a PDF; the condition keeps pdf.js (and its worker) out of the server bundle.
const loadPdfJs = () => import.meta.env.SSR ? Promise.reject(new Error("PDFs are drawn in the browser")) : Promise.all([
	import("pdfjs-dist/legacy/build/pdf.mjs"),
	import("pdfjs-dist/legacy/build/pdf.worker.min.mjs?url"),
]).then(([pdfjs, worker]) => {
	pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
	return pdfjs;
});

/**
 * A PDF on a phone, inside the app: every page drawn at the screen's width and sharp at its pixel density, one under
 * the other to scroll through. Two fingers zoom the document itself, never the app around it; letting go redraws the
 * pages sharp at the new size, around the point the fingers held.
 */
export default function PdfPages({ url, filename, onFail }: { url: string; filename: string; onFail(): void }) {
	const scroller = useRef<HTMLDivElement>(null);
	const content = useRef<HTMLDivElement>(null);
	const failure = useRef(onFail);
	failure.current = onFail;
	const [pdf, setPdf] = useState<{ document: PDFDocumentProxy; pages: Size[] } | null>(null);
	const [width, setWidth] = useState(0);
	const [zoom, setZoom] = useState(1);
	const settle = useRef<{ left: number; top: number } | null>(null);

	useEffect(() => {
		let task: PDFDocumentLoadingTask | undefined;
		let gone = false;
		void loadPdfJs().then(async (pdfjs) => {
			if (gone) return;
			// WebKit drops a page's photos when pdf.js decodes them on an OffscreenCanvas in its worker.
			task = pdfjs.getDocument({ url, isOffscreenCanvasSupported: false });
			const document = await task.promise;
			const pages = await Promise.all(Array.from({ length: document.numPages }, async (_, index) => {
				const { width, height } = (await document.getPage(index + 1)).getViewport({ scale: 1 });
				return { width, height };
			}));
			if (!gone) setPdf({ document, pages });
		}).catch(() => { if (!gone) failure.current(); });
		return () => {
			gone = true;
			void task?.destroy();
		};
	}, [url]);

	useEffect(() => {
		const node = scroller.current!;
		const measure = new ResizeObserver(() => setWidth(node.clientWidth));
		measure.observe(node);
		return () => measure.disconnect();
	}, []);

	// Two fingers: the drawn pages follow them at once, and the sharp redraw waits until they lift.
	useEffect(() => {
		const node = scroller.current!;
		let pinch: Pinch | null = null;
		const spread = (touches: TouchList) => {
			const [a, b] = [touches[0]!, touches[1]!];
			const box = node.getBoundingClientRect();
			return {
				distance: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY),
				x: (a.clientX + b.clientX) / 2 - box.left,
				y: (a.clientY + b.clientY) / 2 - box.top,
			};
		};
		const start = (event: TouchEvent) => {
			if (event.touches.length !== 2) return;
			const at = spread(event.touches);
			pinch = { ...at, scale: 1, dx: 0, dy: 0 };
			content.current!.style.transformOrigin = `${node.scrollLeft + at.x}px ${node.scrollTop + at.y}px`;
		};
		const move = (event: TouchEvent) => {
			if (!pinch || event.touches.length !== 2) return;
			event.preventDefault();
			const at = spread(event.touches);
			const current = Number(content.current!.dataset.zoom);
			pinch.scale = Math.min(MAX_ZOOM / current, Math.max(1 / current, at.distance / pinch.distance));
			pinch.dx = at.x - pinch.x;
			pinch.dy = at.y - pinch.y;
			content.current!.style.transform = `translate(${pinch.dx}px, ${pinch.dy}px) scale(${pinch.scale})`;
		};
		const end = (event: TouchEvent) => {
			if (!pinch || event.touches.length === 2) return;
			const { x, y, scale, dx, dy } = pinch;
			pinch = null;
			// The point that was under the fingers stays under them once the pages are drawn at the new size.
			settle.current = { left: (node.scrollLeft + x) * scale - (x + dx), top: (node.scrollTop + y) * scale - (y + dy) };
			setZoom((value) => Math.min(MAX_ZOOM, Math.max(1, value * scale)));
		};
		// Safari zooms the whole page on its own gesture events unless they are stopped.
		const gesture = (event: Event) => event.preventDefault();
		node.addEventListener("touchstart", start, { passive: true });
		node.addEventListener("touchmove", move, { passive: false });
		node.addEventListener("touchend", end);
		node.addEventListener("touchcancel", end);
		node.addEventListener("gesturestart", gesture);
		node.addEventListener("gesturechange", gesture);
		return () => {
			node.removeEventListener("touchstart", start);
			node.removeEventListener("touchmove", move);
			node.removeEventListener("touchend", end);
			node.removeEventListener("touchcancel", end);
			node.removeEventListener("gesturestart", gesture);
			node.removeEventListener("gesturechange", gesture);
		};
	}, []);

	useLayoutEffect(() => {
		const node = scroller.current!;
		content.current!.style.transform = "";
		if (!settle.current) return;
		node.scrollTo(settle.current);
		settle.current = null;
	}, [zoom]);

	const page = Math.max(0, width - GAP * 2) * zoom;
	return (
		<div ref={scroller} role="document" aria-label={filename} aria-busy={!pdf}
			className="size-full min-h-0 overflow-auto overscroll-contain bg-kumo-recessed [touch-action:pan-x_pan-y]">
			<div ref={content} data-zoom={zoom} style={{ width: width * zoom, padding: GAP * zoom }} className="grid content-start">
				{pdf && width > 0 ? pdf.pages.map((size, index) => (
					<PdfPage key={index} document={pdf.document} number={index + 1} root={scroller}
						width={page} height={(page * size.height) / size.width} gap={index > 0 ? GAP * zoom : 0} />
				)) : <div aria-hidden="true" style={{ height: page * Math.SQRT2 }} className="animate-pulse rounded-sm bg-kumo-fill motion-reduce:animate-none" />}
			</div>
		</div>
	);
}

/** One page: its space held from the start, drawn while it is on screen or close to it, and let go once far away. */
function PdfPage({ document, number, root, width, height, gap }: {
	document: PDFDocumentProxy;
	number: number;
	root: React.RefObject<HTMLDivElement | null>;
	width: number;
	height: number;
	gap: number;
}) {
	const canvas = useRef<HTMLCanvasElement>(null);
	const [near, setNear] = useState(false);

	useEffect(() => {
		const watch = new IntersectionObserver(([entry]) => setNear(Boolean(entry?.isIntersecting)), { root: root.current, rootMargin: "100% 0px" });
		watch.observe(canvas.current!);
		return () => watch.disconnect();
	}, [root]);

	useEffect(() => {
		const shown = canvas.current!;
		if (!near) {
			shown.width = 0;
			shown.height = 0;
			return;
		}
		let task: RenderTask | undefined;
		let gone = false;
		void document.getPage(number).then(async (pdfPage) => {
			if (gone) return;
			const density = Math.min(devicePixelRatio, Math.sqrt(MAX_CANVAS_PIXELS / (width * height)));
			const viewport = pdfPage.getViewport({ scale: (width / pdfPage.getViewport({ scale: 1 }).width) * density });
			// Drawn aside and copied in at once, so the page never blanks while it sharpens.
			const drawn = window.document.createElement("canvas");
			drawn.width = Math.floor(viewport.width);
			drawn.height = Math.floor(viewport.height);
			task = pdfPage.render({ canvas: drawn, viewport });
			await task.promise;
			if (gone) return;
			shown.width = drawn.width;
			shown.height = drawn.height;
			shown.getContext("2d")!.drawImage(drawn, 0, 0);
		}).catch(() => {});
		return () => {
			gone = true;
			task?.cancel();
		};
	}, [document, number, near, width, height]);

	return <canvas ref={canvas} aria-label={`Page ${number}`} style={{ width, height, marginTop: gap }} className="block bg-kumo-tint shadow-sm" />;
}
