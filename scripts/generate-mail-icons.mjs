// Draws every brand's mail icon: an envelope on a tile in the brand's colour, plain and with a red dot for unread mail.
// The *apple-touch-icon.png files are not drawn here: signatures in mail already sent load them.

import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { mailIcons } from "../shared/mail-icons.ts";

const BRANDS = {
	whispyr: ["#f1ebe1", "#1a1a1a"],
	wiser: ["#7f8f48", "#ffffff"],
	marquista: ["#0a0a0a", "#ffffff"],
	"1997visuals": ["#0b3db7", "#ffffff"],
	// The red bracket of the Byoutak logo is the envelope's top-left corner, away from the unread dot.
	byoutak: ["#0a0a0a", "#ffffff", '<path d="M5.5 17V8.5H14" fill="none" stroke="#ff0000" stroke-width="2.6"/>'],
};

const svg = (body) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">${body}</svg>\n`;
const envelope = (ink) => `<g fill="none" stroke="${ink}" stroke-width="2.6"><rect x="5.5" y="8.5" width="21" height="15.5" rx="2"/><path d="m6.5 10.5 9.5 7.5 9.5-7.5" stroke-linejoin="round"/></g>`;
const file = (path) => fileURLToPath(new URL(`../public${path}`, import.meta.url));
const png = (source, size) => sharp(Buffer.from(source), { density: (72 * size) / 32 }).resize(size, size).png({ compressionLevel: 9 });

for (const [brand, [tile, ink, accent = ""]] of Object.entries(BRANDS)) {
	const icons = mailIcons(brand);
	const tab = `<rect width="32" height="32" rx="7" fill="${tile}"/>${envelope(ink)}${accent}`;
	const dot = `<circle cx="24.5" cy="7.5" r="7.5" fill="${tile}"/><circle cx="24.5" cy="7.5" r="6" fill="#e5322d"/>`;
	for (const [paths, source] of [[icons.tab, svg(tab)], [icons.unreadTab, svg(tab + dot)]]) {
		await writeFile(file(paths.svg), source);
		await png(source, 32).toFile(file(paths.png));
	}
	// Phones cut their own corners, so the envelope sits inside the circle every launcher keeps.
	const app = svg(`<rect width="32" height="32" fill="${tile}"/><g transform="translate(16 16) scale(.84) translate(-16 -16.25)">${envelope(ink)}${accent}</g>`);
	for (const [path, size] of [[icons.app180, 180], [icons.app192, 192], [icons.app512, 512]]) await png(app, size).removeAlpha().toFile(file(path));
	await png(svg(envelope("#ffffff")), 96).toFile(file(icons.badge));
}
