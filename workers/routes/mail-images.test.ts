import assert from "node:assert/strict";
import test from "node:test";
import { mailImageRoutes } from "./mail-images.ts";

test("a picture that cannot be had answers with no picture, so the reader shows its alt text instead of an empty box", async () => {
	const response = await mailImageRoutes.request(`/api/v1/mailboxes/me/images?url=${encodeURIComponent("javascript:alert(1)")}`, {}, { BUCKET: {} });
	assert.equal(response.status, 200);
	assert.equal(response.headers.get("X-Mail-Image"), "missing");
	assert.equal((await response.arrayBuffer()).byteLength, 0);
});
