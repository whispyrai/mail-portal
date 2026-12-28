// Brand-registry tests. No framework:
//   node --experimental-strip-types workers/routes/brand.test.ts
// Exits non-zero on the first failed assertion.

import assert from "node:assert/strict";
import {
	resolveBrand,
	brandLogo,
	pageShell,
	pwaManifestFor,
} from "./brand.ts";

// ── resolveBrand: explicit brands resolve to their own identity ──
assert.equal(resolveBrand("wiser").id, "wiser", "wiser id");
assert.equal(resolveBrand("wiser").name, "Wiser", "wiser name");
assert.equal(resolveBrand("wiser").appName, "Wiser Mail", "wiser appName");
assert.equal(resolveBrand("wiser").mark, "/wiser-mark.svg", "wiser mark");

assert.equal(resolveBrand("whispyr").id, "whispyr", "whispyr id");
assert.equal(resolveBrand("whispyr").name, "Whispyr", "whispyr name");
assert.equal(resolveBrand("whispyr").appName, "Whispyr Mail", "whispyr appName");
assert.equal(resolveBrand("whispyr").mark, "/whispyr-mark.svg", "whispyr mark");

// ── fail-safe default: unset/unknown → whispyr (a missing var never breaks the
//    live Whispyr portal — this is the load-bearing byte-identical guarantee) ──
assert.equal(resolveBrand(undefined).id, "whispyr", "unset → whispyr");
assert.equal(resolveBrand("").id, "whispyr", "empty → whispyr");
assert.equal(resolveBrand("bogus").id, "whispyr", "unknown → whispyr");
assert.equal(resolveBrand("constructor").id, "whispyr", "inherited property → whispyr");
assert.equal(resolveBrand("WISER").id, "wiser", "case-insensitive → wiser");

// ── brandLogo: per-brand mark asset + wordmark text ──
{
	const wiser = brandLogo(resolveBrand("wiser"));
	assert.match(wiser, /\/wiser-mark\.svg/, "wiser logo uses the wiser mark");
	assert.match(wiser, />\s*Wiser/, "wiser logo wordmark says Wiser");
	const whispyr = brandLogo(resolveBrand("whispyr"));
	assert.match(whispyr, /\/whispyr-mark\.svg/, "whispyr logo uses the whispyr mark");
	assert.match(whispyr, />\s*Whispyr/, "whispyr logo wordmark says Whispyr");
}

// ── pageShell: the tab and home-screen icons are the brand's own envelope ──
{
	const wiser = pageShell(resolveBrand("wiser"), "Wiser", "<main>Wiser</main>");
	const whispyr = pageShell(resolveBrand("whispyr"), "Whispyr", "<main>Whispyr</main>");
	for (const [name, shell] of [["wiser", wiser], ["whispyr", whispyr]] as const) {
		assert.match(shell, new RegExp(`href="/${name}-mail-icon\\.svg" type="image/svg\\+xml"`), `${name} tab icon`);
		assert.match(shell, new RegExp(`href="/${name}-mail-icon-32\\.png" type="image/png" sizes="32x32"`), `${name} raster tab icon`);
		assert.match(shell, new RegExp(`rel="apple-touch-icon" href="/${name}-mail-icon-180\\.png"`), `${name} home-screen icon`);
	}
	// Add to Home Screen reads install metadata off whatever page is open, and
	// a logged-out visitor only ever sees these Worker-rendered pages.
	for (const [name, shell] of [
		["wiser", wiser],
		["whispyr", whispyr],
		["marquista", pageShell(resolveBrand("marquista"), "Marquista", "<main>Marquista</main>")],
		["1997visuals", pageShell(resolveBrand("1997visuals"), "1997", "<main>1997</main>")],
		["byoutak", pageShell(resolveBrand("byoutak"), "Byoutak", "<main>Byoutak</main>")],
	] as const) {
		assert.match(
			shell,
			/<link rel="manifest" href="\/manifest\.webmanifest">/,
			`${name} pageShell links the manifest`,
		);
		assert.match(
			shell,
			/<meta name="mobile-web-app-capable" content="yes">/,
			`${name} pageShell is installable`,
		);
		// The legacy apple-mobile-web-app-capable tag routes iOS installs down the
		// pre-manifest web-clip path whose push identity is empty, so webpushd
		// answers "denied" without ever prompting. The working Whispyr CRM ships
		// without it; the manifest's display:standalone covers iOS 16.4+.
		assert.doesNotMatch(
			shell,
			/apple-mobile-web-app-capable/,
			`${name} pageShell must not carry the legacy web-clip tag`,
		);
	}
	assert.match(
		wiser,
		/<meta name="apple-mobile-web-app-title" content="Wiser Mail">/,
		"wiser home-screen title",
	);
	assert.match(
		whispyr,
		/<meta name="apple-mobile-web-app-title" content="Whispyr Mail">/,
		"whispyr home-screen title",
	);
}

// ── PWA manifest: install metadata owns brand-specific raster assets ──
{
	const wiser = pwaManifestFor(resolveBrand("wiser"));
	assert.equal(wiser.name, "Wiser Mail");
	// With the legacy web-clip tag gone, display:standalone is the ONLY thing
	// keeping iOS installs standalone (and push-capable) — pin it per brand.
	assert.equal(wiser.display, "standalone", "wiser manifest display mode");
	assert.equal(
		pwaManifestFor(resolveBrand("whispyr")).display,
		"standalone",
		"whispyr manifest display mode",
	);
	assert.deepEqual(
		wiser.icons.map((icon) => icon.src),
		[
			"/wiser-mail-icon-192.png",
			"/wiser-mail-icon-192.png",
			"/wiser-mail-icon-512.png",
			"/wiser-mail-icon-512.png",
		],
	);
	const whispyr = pwaManifestFor(resolveBrand("whispyr"));
	assert.deepEqual(
		whispyr.icons.map((icon) => icon.src),
		["/whispyr-mail-icon-192.png", "/whispyr-mail-icon-192.png", "/whispyr-mail-icon-512.png", "/whispyr-mail-icon-512.png"],
	);
	const marquista = pwaManifestFor(resolveBrand("marquista"));
	assert.equal(marquista.name, "Marquista Mail");
	assert.equal(marquista.display, "standalone", "marquista manifest display mode");
	assert.deepEqual(
		marquista.icons.map((icon) => icon.src),
		[
			"/marquista-mail-icon-192.png",
			"/marquista-mail-icon-192.png",
			"/marquista-mail-icon-512.png",
			"/marquista-mail-icon-512.png",
		],
	);
}

// ── marquista: system Helvetica, so the shell must not preload a font file ──
{
	const marquista = resolveBrand("marquista");
	assert.equal(marquista.id, "marquista", "marquista id");
	assert.equal(marquista.appName, "Marquista Mail", "marquista appName");
	assert.equal(marquista.mailDomain, "marquista.co", "marquista mail domain");
	assert.equal(resolveBrand("MARQUISTA").id, "marquista", "case-insensitive → marquista");
	const shell = pageShell(marquista, "Marquista", "<main>Marquista</main>");
	assert.match(shell, /href="\/marquista-mail-icon\.svg" type="image\/svg\+xml"/, "marquista favicon");
	assert.doesNotMatch(shell, /rel="preload"/, "no font preload for a system-font brand");
	assert.match(
		shell,
		/<meta name="apple-mobile-web-app-title" content="Marquista Mail">/,
		"marquista home-screen title",
	);
	assert.match(brandLogo(marquista), />\s*Marquista/, "marquista wordmark says Marquista");
	const wiserShell = pageShell(resolveBrand("wiser"), "Wiser", "<main>Wiser</main>");
	assert.match(wiserShell, /data-brand="wiser"/);
}

// ── 1997visuals: the mark is the wordmark, so the logo never repeats the name ──
{
	const visuals = resolveBrand("1997visuals");
	assert.equal(visuals.id, "1997visuals", "1997visuals id");
	assert.equal(visuals.appName, "1997 Visuals Mail", "1997visuals appName");
	assert.equal(visuals.mailDomain, "1997visuals.com", "1997visuals mail domain");
	assert.equal(resolveBrand("1997VISUALS").id, "1997visuals", "case-insensitive → 1997visuals");
	const logo = brandLogo(visuals);
	assert.match(logo, /aria-label="1997 Visuals Mail"/, "1997visuals logo is still named for screen readers");
	assert.match(logo, /<b><span>Mail<\/span><\/b>/, "1997visuals logo shows the wordmark, then only Mail");
	assert.match(brandLogo(visuals, { sub: "" }), /<b><\/b>/, "1997visuals logo with no suffix is the wordmark alone");
	assert.match(
		brandLogo(resolveBrand("marquista")),
		/<b>Marquista <span>Mail<\/span><\/b>/,
		"a brand with a symbol mark still spells its name",
	);
	const shell = pageShell(visuals, "1997", "<main>1997</main>");
	assert.match(shell, /href="\/1997visuals-mail-icon\.svg" type="image\/svg\+xml"/, "1997visuals favicon");
	assert.match(shell, /href="\/mail-house\.css"/);
	assert.match(
		shell,
		/<meta name="apple-mobile-web-app-title" content="1997 Visuals Mail">/,
		"1997visuals home-screen title",
	);
	const manifest = pwaManifestFor(visuals);
	assert.equal(manifest.name, "1997 Visuals Mail");
	assert.equal(manifest.display, "standalone", "1997visuals manifest display mode");
	assert.deepEqual(
		manifest.icons.map((icon) => icon.src),
		[
			"/1997visuals-mail-icon-192.png",
			"/1997visuals-mail-icon-192.png",
			"/1997visuals-mail-icon-512.png",
			"/1997visuals-mail-icon-512.png",
		],
	);
}

// ── byoutak: the wordmark logo, then only "Mail" ──
{
	const byoutak = resolveBrand("BYOUTAK");
	assert.equal(byoutak.id, "byoutak", "case-insensitive → byoutak");
	assert.equal(byoutak.mailDomain, "byoutak.com", "byoutak mail domain");
	const logo = brandLogo(byoutak);
	assert.match(logo, /aria-label="Byoutak Mail"/, "byoutak logo is still named for screen readers");
	assert.match(logo, /src="\/byoutak-mark\.svg"/, "byoutak logo uses the byoutak mark");
	assert.match(logo, /<b><span>Mail<\/span><\/b>/, "byoutak logo shows the wordmark, then only Mail");
	const manifest = pwaManifestFor(byoutak);
	assert.equal(manifest.name, "Byoutak Mail");
	assert.equal(manifest.icons[0].src, "/byoutak-mail-icon-192.png");
}

console.log("brand.test.ts: all assertions passed");
