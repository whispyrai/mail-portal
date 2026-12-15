import assert from "node:assert/strict";
import test from "node:test";
import { loadMailImage, prefetchMailImages, sniffImageType } from "./mail-images.ts";

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);

function memoryBucket() {
	const objects = new Map<string, { bytes: Uint8Array; contentType?: string; customMetadata?: Record<string, string> }>();
	return {
		objects,
		async get(key: string) {
			const object = objects.get(key);
			if (!object) return null;
			return { body: new Blob([object.bytes]).stream(), httpMetadata: { contentType: object.contentType }, customMetadata: object.customMetadata };
		},
		async put(key: string, value: Uint8Array, options?: { httpMetadata?: { contentType?: string }; customMetadata?: Record<string, string> }) {
			objects.set(key, { bytes: value, contentType: options?.httpMetadata?.contentType, customMetadata: options?.customMetadata });
		},
	} as unknown as Parameters<typeof loadMailImage>[0] & { objects: Map<string, unknown> };
}

test("only bytes that are a raster image are served; SVG and HTML are refused", () => {
	assert.equal(sniffImageType(PNG), "image/png");
	assert.equal(sniffImageType(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0])), "image/jpeg");
	assert.equal(sniffImageType(new TextEncoder().encode("GIF89a")), "image/gif");
	assert.equal(sniffImageType(new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'>")), null);
	assert.equal(sniffImageType(new TextEncoder().encode("<!doctype html>")), null);
});

test("a picture is fetched once without the reader's details, then served from storage", async () => {
	const bucket = memoryBucket();
	const requests: RequestInit[] = [];
	const fetcher = (async (_url: string, init: RequestInit) => {
		requests.push(init);
		return new Response(PNG, { headers: { "content-type": "text/plain" } });
	}) as unknown as typeof fetch;
	const first = await loadMailImage(bucket, "http://sender.example/logo.png", fetcher);
	assert.equal(first?.type, "image/png");
	const again = await loadMailImage(bucket, "http://sender.example/logo.png", fetcher);
	assert.equal(again?.type, "image/png");
	assert.equal(requests.length, 1);
	const headers = new Headers(requests[0]!.headers);
	assert.equal(headers.get("cookie"), null);
	assert.equal(headers.get("referer"), null);
});

test("a dead address is remembered and answered as missing without asking again", async () => {
	const bucket = memoryBucket();
	let calls = 0;
	const fetcher = (async () => {
		calls++;
		return new Response("not found", { status: 404 });
	}) as unknown as typeof fetch;
	assert.equal(await loadMailImage(bucket, "https://gone.example/a.png", fetcher), null);
	assert.equal(await loadMailImage(bucket, "https://gone.example/a.png", fetcher), null);
	assert.equal(calls, 1);
});

test("redirects are followed only to other web addresses, and oversized pictures are refused", async () => {
	const bucket = memoryBucket();
	const fetcher = (async (url: string) => url.endsWith("/start")
		? new Response(null, { status: 302, headers: { location: "/final.png" } })
		: new Response(PNG)) as unknown as typeof fetch;
	assert.equal((await loadMailImage(bucket, "https://cdn.example/start", fetcher))?.type, "image/png");
	const huge = (async () => new Response(PNG, { headers: { "content-length": String(50 * 1024 * 1024) } })) as unknown as typeof fetch;
	assert.equal(await loadMailImage(bucket, "https://cdn.example/huge.png", huge), null);
	const toFile = (async () => new Response(null, { status: 302, headers: { location: "file:///etc/passwd" } })) as unknown as typeof fetch;
	assert.equal(await loadMailImage(bucket, "https://cdn.example/bad", toFile), null);
});

test("a new message's pictures are fetched on arrival: src, srcset, background and CSS url()", async () => {
	const bucket = memoryBucket();
	const asked: string[] = [];
	const fetcher = (async (url: string) => {
		asked.push(url);
		return new Response(PNG);
	}) as unknown as typeof fetch;
	await prefetchMailImages(bucket, `<img src="https://a.example/1.png?x=1&amp;y=2"><img srcset="//b.example/2.png 1x, https://b.example/3.png 2x">
		<td background="http://c.example/4.png"></td><div style="background:url('https://d.example/5.png')"></div><img src="cid:logo"><img src="data:image/png;base64,AA==">`, fetcher);
	assert.deepEqual(asked.sort(), ["http://c.example/4.png", "https://a.example/1.png?x=1&y=2", "https://b.example/2.png", "https://b.example/3.png", "https://d.example/5.png"]);
});
