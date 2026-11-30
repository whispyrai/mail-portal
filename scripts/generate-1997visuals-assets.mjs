// Generate every raster asset from the tracked 1997 wordmark. The opaque tiles
// are the one 1997visuals.com ships as its favicon: the blue wordmark on a
// cream field. Install icons keep the wordmark inside the maskable safe zone;
// the push badge is the wordmark alone on transparent.

import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const source = path.join(root, "public/1997visuals-mark.svg");
const cream = "#f5f3ed";

async function icon(filename, size, markWidth, background) {
	const mark = await sharp(source).resize({ width: markWidth }).png().toBuffer();
	const canvas = sharp({
		create: {
			width: size,
			height: size,
			channels: background ? 3 : 4,
			background: background ?? { r: 0, g: 0, b: 0, alpha: 0 },
		},
	}).composite([{ input: mark, gravity: "center" }]);
	await (background ? canvas.removeAlpha() : canvas)
		.png({ compressionLevel: 9, palette: true })
		.toFile(path.join(root, "public", filename));
}

await Promise.all([
	icon("1997visuals-icon-192.png", 192, 126, cream),
	icon("1997visuals-icon-512.png", 512, 338, cream),
	icon("1997visuals-apple-touch-icon.png", 180, 136, cream),
	icon("1997visuals-favicon-32.png", 32, 28, cream),
	icon("1997visuals-badge-96.png", 96, 84),
]);
