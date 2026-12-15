import { decodeHtmlEntities } from "./html-entities.ts";

/**
 * Remote mail images are read through our own route, never from the sender: the sender sees our server fetch the
 * picture once, when the mail arrives, and never learns when, where or on what device it was opened.
 */

/** The absolute address a mail image names, or null when it is not a fetchable web image. */
export function remoteImageUrl(value: string): string | null {
	const raw = value.trim();
	if (!/^(?:https?:)?\/\//i.test(raw)) return null;
	try {
		const url = new URL(raw.startsWith("//") ? `https:${raw}` : raw);
		if (url.username || url.password || !/^(?:80|443|)$/.test(url.port)) return null;
		url.hash = "";
		return url.href;
	} catch {
		return null;
	}
}

/** Where the reader loads a remote image. */
export function mailImagePath(mailboxId: string, url: string): string {
	return `/api/v1/mailboxes/${encodeURIComponent(mailboxId)}/images?url=${encodeURIComponent(url)}`;
}

const ATTRIBUTE = /\s(src|srcset|background)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
const CSS_URL = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"]*))\s*\)/gi;

/** Every remote image a body draws, as the reader will ask for it: src, each srcset candidate, background and CSS url(). */
export function remoteImageUrls(html: string): string[] {
	const found = new Set<string>();
	const add = (value: string | undefined) => {
		const url = value && remoteImageUrl(decodeHtmlEntities(value));
		if (url) found.add(url);
	};
	for (const [, name, ...values] of html.matchAll(ATTRIBUTE)) {
		const value = values.find((item) => item !== undefined) ?? "";
		if (name!.toLowerCase() === "srcset") for (const candidate of value.split(",")) add(candidate.trim().split(/\s+/)[0]);
		else add(value);
	}
	for (const [, ...values] of html.matchAll(CSS_URL)) add(values.find((item) => item !== undefined));
	return [...found];
}
