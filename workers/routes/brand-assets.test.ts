import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { mailIcons } from "../../shared/mail-icons.ts";

const publicDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../public");

const brands = { whispyr: "#f1ebe1", wiser: "#7f8f48", marquista: "#0a0a0a", "1997visuals": "#0b3db7", byoutak: "#0a0a0a" };

/** An image drawn at 32 px, and a reader of one of its pixels. */
async function drawn(file: string) {
	const { data, info } = await sharp(path.join(publicDir, file), { density: 72 }).resize(32, 32).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
	return (x: number, y: number) => [...data.subarray((y * info.width + x) * 4, (y * info.width + x) * 4 + 4)];
}
const near = (pixel: number[], hex: string) => [1, 3, 5].every((at, channel) => Math.abs(pixel[channel] - Number.parseInt(hex.slice(at, at + 2), 16)) <= 6);

for (const [brand, tile] of Object.entries(brands)) {
	const icons = mailIcons(brand);

	test(`${brand}: every icon is there at its size, app icons opaque, the push badge a shape on nothing`, async () => {
		for (const [file, size, alpha] of [
			[icons.tab.png, 32, true],
			[icons.unreadTab.png, 32, true],
			[icons.app180, 180, false],
			[icons.app192, 192, false],
			[icons.app512, 512, false],
			[icons.badge, 96, true],
		] as const) {
			const { format, width, height, hasAlpha } = await sharp(path.join(publicDir, file)).metadata();
			assert.deepEqual({ file, format, width, height, hasAlpha }, { file, format: "png", width: size, height: size, hasAlpha: alpha });
		}
	});

	test(`${brand}: the tab icon is a tile in the brand's colour, and only the unread one carries a red dot, inside the tile`, async () => {
		for (const [read, unread] of [[icons.tab.svg, icons.unreadTab.svg], [icons.tab.png, icons.unreadTab.png]]) {
			const [readAt, unreadAt] = [await drawn(read), await drawn(unread)];
			assert.ok(near(readAt(3, 16), tile) && near(unreadAt(3, 16), tile), "tile colour");
			assert.ok(near(unreadAt(25, 7), "#e5322d"), "red dot");
			assert.ok(!near(readAt(25, 7), "#e5322d"), "no dot once read");
			for (let at = 0; at < 32; at++) assert.ok(!near(unreadAt(31, at), "#e5322d") && !near(unreadAt(at, 0), "#e5322d"), "the dot stays inside");
		}
	});
}
