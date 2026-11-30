// Brand-registry tests. No framework (matches workers/quiz/grading.test.ts):
//   node --experimental-strip-types workers/routes/brand.test.ts
// Exits non-zero on the first failed assertion.

import assert from "node:assert/strict";
import {
	resolveBrand,
	brandLogo,
	brandCss,
	pageShell,
	pwaManifestFor,
} from "./brand.ts";

// ── resolveBrand: explicit brands resolve to their own identity ──
assert.equal(resolveBrand("wiser").id, "wiser", "wiser id");
assert.equal(resolveBrand("wiser").name, "Wiser", "wiser name");
assert.equal(resolveBrand("wiser").appName, "Wiser Mail", "wiser appName");
assert.equal(resolveBrand("wiser").mark, "/wiser-mark.svg", "wiser mark");
assert.equal(resolveBrand("wiser").pwaIcon192, "/wiser-icon-192.png", "wiser PWA 192 icon");
assert.equal(resolveBrand("wiser").pwaIcon512, "/wiser-icon-512.png", "wiser PWA 512 icon");
assert.equal(
	resolveBrand("wiser").appleTouchIcon,
	"/wiser-apple-touch-icon.png",
	"wiser Apple touch icon",
);
assert.equal(
	resolveBrand("wiser").notificationBadge,
	"/wiser-badge-96.png",
	"wiser notification badge",
);
assert.equal(
	resolveBrand("wiser").legacyFavicon,
	"/wiser-favicon-32.png",
	"wiser raster favicon",
);
assert.match(resolveBrand("wiser").fontFamily, /Inter/, "wiser font is Inter");

assert.equal(resolveBrand("whispyr").id, "whispyr", "whispyr id");
assert.equal(resolveBrand("whispyr").name, "Whispyr", "whispyr name");
assert.equal(resolveBrand("whispyr").appName, "Whispyr Mail", "whispyr appName");
assert.equal(resolveBrand("whispyr").mark, "/whispyr-mark.svg", "whispyr mark");
assert.equal(resolveBrand("whispyr").pwaIcon192, "/icon-192.png", "whispyr PWA 192 icon");
assert.equal(resolveBrand("whispyr").pwaIcon512, "/icon-512.png", "whispyr PWA 512 icon");
assert.equal(
	resolveBrand("whispyr").appleTouchIcon,
	"/apple-touch-icon.png",
	"whispyr Apple touch icon",
);
assert.equal(
	resolveBrand("whispyr").notificationBadge,
	"/favicon-32.png",
	"whispyr notification badge",
);
assert.equal(resolveBrand("whispyr").legacyFavicon, "/favicon.ico", "whispyr legacy favicon");
assert.match(resolveBrand("whispyr").fontFamily, /Kamerik 105/, "whispyr font is Kamerik");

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

// ── pageShell: each brand owns the modern SVG favicon path ──
{
	const wiser = pageShell(resolveBrand("wiser"), "Wiser", "<main>Wiser</main>");
	const whispyr = pageShell(resolveBrand("whispyr"), "Whispyr", "<main>Whispyr</main>");
	assert.match(wiser, /href="\/wiser-mark\.svg" type="image\/svg\+xml"/, "wiser favicon");
	assert.match(
		wiser,
		/href="\/wiser-apple-touch-icon\.png"/,
		"wiser Apple touch icon",
	);
	assert.match(
		wiser,
		/href="\/wiser-favicon-32\.png" type="image\/png"/,
		"wiser raster favicon",
	);
	assert.match(whispyr, /href="\/favicon\.svg" type="image\/svg\+xml"/, "whispyr favicon");
	assert.match(whispyr, /href="\/apple-touch-icon\.png"/, "whispyr Apple touch icon");
	assert.match(
		whispyr,
		/href="\/favicon\.ico" type="image\/x-icon"/,
		"whispyr legacy favicon",
	);
	// Add to Home Screen reads install metadata off whatever page is open, and
	// a logged-out visitor only ever sees these Worker-rendered pages.
	for (const [name, shell] of [
		["wiser", wiser],
		["whispyr", whispyr],
		["marquista", pageShell(resolveBrand("marquista"), "Marquista", "<main>Marquista</main>")],
		["1997visuals", pageShell(resolveBrand("1997visuals"), "1997", "<main>1997</main>")],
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
			"/wiser-icon-192.png",
			"/wiser-icon-192.png",
			"/wiser-icon-512.png",
			"/wiser-icon-512.png",
		],
	);
	const whispyr = pwaManifestFor(resolveBrand("whispyr"));
	assert.deepEqual(
		whispyr.icons.map((icon) => icon.src),
		["/icon-192.png", "/icon-192.png", "/icon-512.png", "/icon-512.png"],
	);
	const marquista = pwaManifestFor(resolveBrand("marquista"));
	assert.equal(marquista.name, "Marquista Mail");
	assert.equal(marquista.display, "standalone", "marquista manifest display mode");
	assert.deepEqual(
		marquista.icons.map((icon) => icon.src),
		[
			"/marquista-icon-192.png",
			"/marquista-icon-192.png",
			"/marquista-icon-512.png",
			"/marquista-icon-512.png",
		],
	);
}

// ── brandCss: each brand emits ONLY its own palette + font, never the other's ──
{
	const wiser = brandCss(resolveBrand("wiser"));
	assert.match(wiser, /Inter/, "wiser css declares Inter");
	assert.match(wiser, /70 28% 38%/, "wiser css uses the olive accent");
	const whispyr = brandCss(resolveBrand("whispyr"));
	assert.match(whispyr, /Kamerik 105/, "whispyr css declares Kamerik");
	assert.match(whispyr, /#1a1a1a/, "whispyr css uses charcoal");
	assert.ok(!whispyr.includes("70 28% 38%"), "whispyr css contains no olive");
	assert.ok(!wiser.includes("Kamerik"), "wiser css contains no Kamerik");
}


// ── marquista: system Helvetica, so the shell must not preload a font file ──
{
	const marquista = resolveBrand("marquista");
	assert.equal(marquista.id, "marquista", "marquista id");
	assert.equal(marquista.appName, "Marquista Mail", "marquista appName");
	assert.equal(marquista.mailDomain, "marquista.co", "marquista mail domain");
	assert.match(marquista.fontFamily, /Helvetica/, "marquista font is Helvetica");
	assert.equal(resolveBrand("MARQUISTA").id, "marquista", "case-insensitive → marquista");
	const shell = pageShell(marquista, "Marquista", "<main>Marquista</main>");
	assert.match(shell, /href="\/marquista-mark\.svg" type="image\/svg\+xml"/, "marquista favicon");
	assert.doesNotMatch(shell, /rel="preload"/, "no font preload for a system-font brand");
	assert.match(
		shell,
		/<meta name="apple-mobile-web-app-title" content="Marquista Mail">/,
		"marquista home-screen title",
	);
	assert.match(brandLogo(marquista), />\s*Marquista/, "marquista wordmark says Marquista");
	const wiserShell = pageShell(resolveBrand("wiser"), "Wiser", "<main>Wiser</main>");
	assert.match(wiserShell, /rel="preload" href="\/fonts\/Inter-Regular\.woff2"/, "wiser still preloads Inter");
}

// ── 1997visuals: the mark is the wordmark, so the logo never repeats the name ──
{
	const visuals = resolveBrand("1997visuals");
	assert.equal(visuals.id, "1997visuals", "1997visuals id");
	assert.equal(visuals.appName, "1997 Mail", "1997visuals appName");
	assert.equal(visuals.mailDomain, "1997visuals.com", "1997visuals mail domain");
	assert.equal(resolveBrand("1997VISUALS").id, "1997visuals", "case-insensitive → 1997visuals");
	const logo = brandLogo(visuals);
	assert.match(logo, /aria-label="1997 Mail"/, "1997visuals logo is still named for screen readers");
	assert.match(logo, /<b><span>Mail<\/span><\/b>/, "1997visuals logo shows the wordmark, then only Mail");
	assert.match(brandLogo(visuals, { sub: "" }), /<b><\/b>/, "1997visuals logo with no suffix is the wordmark alone");
	assert.match(
		brandLogo(resolveBrand("marquista")),
		/<b>Marquista <span>Mail<\/span><\/b>/,
		"a brand with a symbol mark still spells its name",
	);
	const css = brandCss(visuals);
	assert.match(css, /Manrope-Variable\.woff2/, "1997visuals css declares Manrope");
	assert.match(css, /--accent:#0b3db7/, "1997visuals css uses the logo blue");
	assert.match(css, /--mark-height:18px/, "1997visuals sizes its wordmark to the text beside it");
	assert.doesNotMatch(brandCss(resolveBrand("marquista")), /--mark-height:|Manrope|0b3db7/, "other brands keep the default mark size and their own palette");
	const shell = pageShell(visuals, "1997", "<main>1997</main>");
	assert.match(shell, /href="\/1997visuals-favicon\.svg" type="image\/svg\+xml"/, "1997visuals favicon");
	assert.match(shell, /rel="preload" href="\/fonts\/Manrope-Variable\.woff2"/, "1997visuals preloads Manrope");
	assert.match(
		shell,
		/<meta name="apple-mobile-web-app-title" content="1997 Mail">/,
		"1997visuals home-screen title",
	);
	const manifest = pwaManifestFor(visuals);
	assert.equal(manifest.name, "1997 Mail");
	assert.equal(manifest.display, "standalone", "1997visuals manifest display mode");
	assert.deepEqual(
		manifest.icons.map((icon) => icon.src),
		[
			"/1997visuals-icon-192.png",
			"/1997visuals-icon-192.png",
			"/1997visuals-icon-512.png",
			"/1997visuals-icon-512.png",
		],
	);
}

console.log("brand.test.ts: all assertions passed");
