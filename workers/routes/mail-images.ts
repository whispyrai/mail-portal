import { Hono } from "hono";
import { remoteImageUrl } from "../../shared/mail-images.ts";
import { loadMailImage } from "../lib/mail-images.ts";
import { PRIVATE_FOR_A_DAY } from "../lib/response-privacy.ts";
import type { MailboxContext } from "../lib/mailbox.ts";

// A picture that cannot be had draws as nothing: no broken-image glyph and no failed request in the reader's console.
const TRANSPARENT_PIXEL = Uint8Array.from(atob("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"), (c) => c.charCodeAt(0));

export const mailImageRoutes = new Hono<MailboxContext>().get("/api/v1/mailboxes/:mailboxId/images", async (c) => {
	const url = remoteImageUrl(c.req.query("url") ?? "");
	const image = url ? await loadMailImage(c.env.BUCKET, url) : null;
	return new Response(image?.body ?? TRANSPARENT_PIXEL, {
		headers: {
			"Content-Type": image?.type ?? "image/gif",
			"Cache-Control": PRIVATE_FOR_A_DAY,
			"Content-Security-Policy": "default-src 'none'",
			"Cross-Origin-Resource-Policy": "same-origin",
			"X-Content-Type-Options": "nosniff",
			...(image ? {} : { "X-Mail-Image": "missing" }),
		},
	});
});
