// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0
//
// Brand registry for the Worker-rendered pages (login, admin, bulk, landing,
// OAuth consent). One shared codebase serves multiple brands; the active
// brand is selected at runtime by the `BRAND` env var and resolved via
// `resolveBrand(env.BRAND)` (unset/unknown → whispyr, so a missing var can never
// break the live portal). Each brand fully declares its own palette, font, mark,
// and wordmark. Brand assets are served statically from public/ (fonts/, *.svg).
//
// Two brand seams are kept in sync by hand: this module (server HTML pages) and
// app/index.css (the React SPA, via `:root[data-brand="..."]`).

export type Brand = "whispyr" | "wiser" | "marquista" | "1997visuals";

export type BrandConfig = {
	/** Stable brand id — also the `data-brand` value on the SPA `<html>`. */
	id: Brand;
	/** Wordmark text. */
	name: string;
	/** Page-title brand, e.g. "Whispyr Mail". */
	appName: string;
	/** Logo mark asset path (served from public/). */
	mark: string;
	/** Modern SVG favicon asset path. */
	favicon: string;
	/** Install and connector PNGs. */
	pwaIcon192: string;
	pwaIcon512: string;
	/** Home-screen icon used by Apple devices. */
	appleTouchIcon: string;
	/** Monochrome-capable notification badge. */
	notificationBadge: string;
	/** Raster fallback for browsers that do not use the SVG favicon. */
	legacyFavicon: string;
	legacyFaviconType: "image/png" | "image/x-icon";
	legacyFaviconSizes: string;
	markWidth: number;
	markHeight: number;
	/** True when the mark already spells the brand name, so the logo does not repeat it. */
	markIsWordmark?: true;
	/** Marketing site (MCP/OAuth metadata). */
	websiteUrl: string;
	/** Absolute origin of the mail app (MCP/OAuth absolute asset URLs). */
	mailOrigin: string;
	/** `<meta name="theme-color">`. */
	themeColor: string;
	/** Email-address domain, used in address placeholders. */
	mailDomain: string;
	/** Login-page tagline (shown when not bootstrapping). */
	loginTagline: string;
	/** Login-page footer note. */
	loginNote: string;
	/** Landing-page description (inline HTML allowed). */
	landingBlurb: string;
};

const BRANDS: Record<Brand, BrandConfig> = {
	// Whispyr — the live production portal. Values reproduce today's look exactly
	// (charcoal ink + charcoal primary actions, warm off-white canvas, Kamerik).
	whispyr: {
		id: "whispyr",
		name: "Whispyr",
		appName: "Whispyr Mail",
		mark: "/whispyr-mark.svg",
		favicon: "/favicon.svg",
		pwaIcon192: "/icon-192.png",
		pwaIcon512: "/icon-512.png",
		appleTouchIcon: "/apple-touch-icon.png",
		notificationBadge: "/favicon-32.png",
		legacyFavicon: "/favicon.ico",
		legacyFaviconType: "image/x-icon",
		legacyFaviconSizes: "48x48 32x32 16x16",
		markWidth: 22,
		markHeight: 36,
		websiteUrl: "https://whispyrai.com",
		mailOrigin: "https://mail.whispyrcrm.com",
		themeColor: "rgb(250 248 245)",

		mailDomain: "whispyrcrm.com",
		loginTagline: "Whispyr sales mail portal",
		loginNote: "Whispyr sales team only.",
		landingBlurb: `This is the outreach mail domain for the <strong>Whispyr</strong> sales team. Whispyr is an
    AI-powered sales platform that helps real estate teams close more deals with WhatsApp,
    AI lead scoring, and automated outreach.`,
	},
	// Wiser — the team portal. Reuses the Wiser product's light tokens: olive
	// primary action, warm-cream canvas, near-charcoal ink, Inter. Forced light.
	wiser: {
		id: "wiser",
		name: "Wiser",
		appName: "Wiser Mail",
		mark: "/wiser-mark.svg",
		favicon: "/wiser-mark.svg",
		pwaIcon192: "/wiser-icon-192.png",
		pwaIcon512: "/wiser-icon-512.png",
		appleTouchIcon: "/wiser-apple-touch-icon.png",
		notificationBadge: "/wiser-badge-96.png",
		legacyFavicon: "/wiser-favicon-32.png",
		legacyFaviconType: "image/png",
		legacyFaviconSizes: "32x32",
		markWidth: 30,
		markHeight: 30,
		websiteUrl: "https://wiserchat.ai",
		mailOrigin: "https://mail.wiserchat.ai",
		themeColor: "rgb(249 247 243)",

		mailDomain: "wiserchat.ai",
		loginTagline: "Wiser team mail",
		loginNote: "Wiser team only.",
		landingBlurb: `This is the internal team mail portal for <strong>Wiser</strong>.`,
	},
	// Marquista — the production house's team portal. Mirrors marquista.co:
	// black and white, Helvetica, the serif "M" of the wordmark as the mark.
	// Helvetica is a system font here, so there is nothing to self-host.
	marquista: {
		id: "marquista",
		name: "Marquista",
		appName: "Marquista Mail",
		mark: "/marquista-mark.svg",
		favicon: "/marquista-mark.svg",
		pwaIcon192: "/marquista-icon-192.png",
		pwaIcon512: "/marquista-icon-512.png",
		appleTouchIcon: "/marquista-apple-touch-icon.png",
		notificationBadge: "/marquista-badge-96.png",
		legacyFavicon: "/marquista-favicon-32.png",
		legacyFaviconType: "image/png",
		legacyFaviconSizes: "32x32",
		markWidth: 37,
		markHeight: 30,
		websiteUrl: "https://marquista.co",
		mailOrigin: "https://mail.marquista.co",
		themeColor: "rgb(255 255 255)",

		mailDomain: "marquista.co",
		loginTagline: "Marquista team mail",
		loginNote: "Marquista team only.",
		landingBlurb: `This is the team mail portal for <strong>Marquista</strong>, a production house creating content for social media, TV commercials, and music videos.`,
	},
	// 1997 — the production house's team portal. Mirrors 1997visuals.com: white
	// and near-black with the logo's blue as the one accent, Manrope type. The
	// logo is the "1997" wordmark itself, so it stands in for the brand name;
	// the square assets are the cream tile the site ships as its favicon.
	"1997visuals": {
		id: "1997visuals",
		name: "1997 Visuals",
		appName: "1997 Visuals Mail",
		mark: "/1997visuals-mark.svg",
		favicon: "/1997visuals-favicon.svg",
		pwaIcon192: "/1997visuals-icon-192.png",
		pwaIcon512: "/1997visuals-icon-512.png",
		appleTouchIcon: "/1997visuals-apple-touch-icon.png",
		notificationBadge: "/1997visuals-badge-96.png",
		legacyFavicon: "/1997visuals-favicon-32.png",
		legacyFaviconType: "image/png",
		legacyFaviconSizes: "32x32",
		markWidth: 62,
		markHeight: 18,
		markIsWordmark: true,
		websiteUrl: "https://1997visuals.com",
		mailOrigin: "https://mail.1997visuals.com",
		themeColor: "rgb(255 255 255)",

		mailDomain: "1997visuals.com",
		loginTagline: "1997 team mail",
		loginNote: "1997 team only.",
		landingBlurb: `This is the team mail portal for <strong>1997 Visuals</strong>, a creative production house making campaign films and social-first content.`,
	},
};

/**
 * Resolve the active brand from the `BRAND` env var. Case-insensitive; an
 * unset, empty, or unknown value falls back to Whispyr so a missing/typo'd var
 * can never break the live production portal.
 */
export function resolveBrand(value: string | undefined | null): BrandConfig {
	const key = (value ?? "").trim().toLowerCase();
	if (key === "wiser") return BRANDS.wiser;
	if (key === "marquista") return BRANDS.marquista;
	if (key === "1997visuals") return BRANDS["1997visuals"];
	return BRANDS.whispyr;
}

/** Install metadata for the active brand's public web-manifest endpoint. */
export function pwaManifestFor(b: BrandConfig) {
	return {
		id: "/",
		name: b.appName,
		short_name: b.name,
		description: `${b.name} team mail`,
		start_url: "/",
		scope: "/",
		display: "standalone",
		theme_color: b.themeColor,
		background_color: b.themeColor,
		icons: [
			{ src: b.pwaIcon192, sizes: "192x192", type: "image/png", purpose: "any" },
			{
				src: b.pwaIcon192,
				sizes: "192x192",
				type: "image/png",
				purpose: "maskable",
			},
			{ src: b.pwaIcon512, sizes: "512x512", type: "image/png", purpose: "any" },
			{
				src: b.pwaIcon512,
				sizes: "512x512",
				type: "image/png",
				purpose: "maskable",
			},
		],
	};
}

/** The brand mark + wordmark. `href` defaults to the inbox; `sub` is the suffix word. */
export function brandLogo(
	b: BrandConfig,
	opts: { href?: string; sub?: string } = {},
): string {
	const href = opts.href ?? "/";
	const sub = opts.sub ?? "Mail";
	const words = [b.markIsWordmark ? "" : b.name, sub && `<span>${sub}</span>`];
	return `<a class="brand" href="${href}" aria-label="${b.name} ${sub}">
  <img src="${b.mark}" alt="" width="${b.markWidth}" height="${b.markHeight}">
  <b>${words.filter(Boolean).join(" ")}</b>
</a>`;
}

/**
 * Full HTML document with the brand's styles applied.
 *
 * Carries the same install metadata as the SPA shell in app/root.tsx. iOS
 * snapshots web-app metadata from whichever page is open at Add to Home Screen
 * time, and a logged-out visitor is redirected to /login — so without this the
 * saved icon opens in a browser chrome instead of standalone.
 */
export function pageShell(b: BrandConfig, title: string, body: string): string {
	return `<!doctype html><html lang="en" data-brand="${b.id}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<script>try{const m=localStorage.getItem("mail-portal:theme");document.documentElement.dataset.mode=m==="dark"||m!=="light"&&matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light"}catch{document.documentElement.dataset.mode=matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light"}</script>
<meta name="robots" content="noindex">
<meta name="theme-color" content="${b.themeColor}">
<link rel="manifest" href="/manifest.webmanifest">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="${b.appName}">
<link rel="icon" href="${b.favicon}" type="image/svg+xml">
<link rel="icon" href="${b.legacyFavicon}" type="${b.legacyFaviconType}" sizes="${b.legacyFaviconSizes}">
<link rel="apple-touch-icon" href="${b.appleTouchIcon}">
<link rel="stylesheet" href="/mail-house.css">
<link rel="stylesheet" href="/mail-worker.css">
<title>${title}</title></head><body>${body}</body></html>`;
}
