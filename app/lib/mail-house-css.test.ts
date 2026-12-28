import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const css = readFileSync(new URL("../../public/mail-house.css", import.meta.url), "utf8");
const block = (selector: string) => css.match(new RegExp(`${selector.replace(/[[\]"]/g, "\\$&")} \\{([^}]*)\\}`))?.[1] ?? "";

test("a brand with its own primary fill keeps it in dark mode, never the generic dark gold", () => {
	for (const brand of ["wiser", "marquista", "1997visuals", "byoutak"]) {
		assert.match(block(`:root[data-brand="${brand}"]`), /--color-kumo-brand:/, brand);
		const dark = block(`:root[data-mode="dark"][data-brand="${brand}"]`);
		assert.match(dark, /--color-kumo-brand:/, `${brand} dark`);
		assert.match(dark, /--color-kumo-brand-hover:/, `${brand} dark`);
	}
});
