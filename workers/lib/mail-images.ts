import { remoteImageUrl, remoteImageUrls } from "../../shared/mail-images.ts";

/**
 * Remote mail images, fetched by us and kept in R2 under a hash of their address. A picture is fetched once, normally
 * when its mail arrives, so a sender's server never sees the reader; a dead or non-image address is remembered for a
 * day and answered with a transparent pixel.
 */

export type MailImageBucket = Pick<R2Bucket, "get" | "put">;
export type MailImage = { body: ReadableStream | ArrayBuffer; type: string } | null;

const MAX_BYTES = 10 * 1024 * 1024;
const TIMEOUT_MS = 8_000;
const MAX_REDIRECTS = 5;
const MISSING_RETRY_MS = 24 * 60 * 60 * 1000;
const PREFETCH_LIMIT = 40;
const PREFETCH_CONCURRENCY = 6;

/** The image type its first bytes prove, or null. SVG is refused: it is a document that can carry script. */
export function sniffImageType(bytes: Uint8Array): string | null {
	const ascii = (start: number, end: number) => String.fromCharCode(...bytes.subarray(start, end));
	if (bytes[0] === 0x89 && ascii(1, 4) === "PNG") return "image/png";
	if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
	if (ascii(0, 4) === "GIF8") return "image/gif";
	if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
	if (ascii(4, 8) === "ftyp" && /^avi[fs]$/.test(ascii(8, 12))) return "image/avif";
	if (ascii(0, 2) === "BM") return "image/bmp";
	if (bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 1 && bytes[3] === 0) return "image/x-icon";
	return null;
}

async function storageKey(url: string): Promise<string> {
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(url)));
	return `mail-images/${Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

async function readCapped(response: Response): Promise<Uint8Array | null> {
	if (Number(response.headers.get("content-length") ?? 0) > MAX_BYTES || !response.body) return null;
	const chunks: Uint8Array[] = [];
	let size = 0;
	for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
		size += chunk.byteLength;
		if (size > MAX_BYTES) return null;
		chunks.push(chunk);
	}
	const bytes = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return bytes;
}

/** Fetches like a mail client's proxy: no cookies, no referrer, nothing that names the reader. */
async function fetchImage(url: string, fetcher: typeof fetch): Promise<{ bytes: Uint8Array; type: string } | null> {
	const signal = AbortSignal.timeout(TIMEOUT_MS);
	let address = url;
	for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
		const response = await fetcher(address, {
			redirect: "manual",
			signal,
			headers: { accept: "image/avif,image/webp,image/png,image/*;q=0.8", "user-agent": "Mozilla/5.0 (compatible; MailImageProxy)" },
		});
		if (response.status >= 300 && response.status < 400 && response.headers.has("location")) {
			await response.body?.cancel();
			const next = remoteImageUrl(new URL(response.headers.get("location")!, address).href);
			if (!next) return null;
			address = next;
			continue;
		}
		if (!response.ok) {
			await response.body?.cancel();
			return null;
		}
		const bytes = await readCapped(response);
		const type = bytes && sniffImageType(bytes);
		return bytes && type ? { bytes, type } : null;
	}
	return null;
}

/** The stored picture for an address, fetching it on first use. Null means it is not a reachable image. */
export async function loadMailImage(bucket: MailImageBucket, url: string, fetcher: typeof fetch = fetch): Promise<MailImage> {
	const key = await storageKey(url);
	const stored = await bucket.get(key);
	if (stored) {
		const missingSince = Number(stored.customMetadata?.missing ?? 0);
		if (!missingSince) return { body: stored.body, type: stored.httpMetadata?.contentType ?? "application/octet-stream" };
		await stored.body.cancel();
		if (Date.now() - missingSince < MISSING_RETRY_MS) return null;
	}
	const image = await fetchImage(url, fetcher).catch(() => null);
	if (!image) {
		await bucket.put(key, new Uint8Array(), { customMetadata: { missing: String(Date.now()) } });
		return null;
	}
	await bucket.put(key, image.bytes, { httpMetadata: { contentType: image.type } });
	return { body: image.bytes.buffer as ArrayBuffer, type: image.type };
}

/** Fetch a new message's pictures now, so opening it later reaches no sender. */
export async function prefetchMailImages(bucket: MailImageBucket, html: string | null | undefined, fetcher: typeof fetch = fetch): Promise<void> {
	const urls = html ? remoteImageUrls(html).slice(0, PREFETCH_LIMIT) : [];
	let next = 0;
	await Promise.all(Array.from({ length: Math.min(PREFETCH_CONCURRENCY, urls.length) }, async () => {
		while (next < urls.length) {
			const image = await loadMailImage(bucket, urls[next++]!, fetcher).catch(() => null);
			if (image && image.body instanceof ReadableStream) await image.body.cancel();
		}
	}));
}
