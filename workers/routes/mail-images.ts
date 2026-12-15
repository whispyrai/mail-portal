import { Hono } from "hono";
import { remoteImageUrl } from "../../shared/mail-images.ts";
import { loadMailImage } from "../lib/mail-images.ts";
import { PRIVATE_FOR_A_DAY } from "../lib/response-privacy.ts";
import type { MailboxContext } from "../lib/mailbox.ts";

export const mailImageRoutes = new Hono<MailboxContext>().get("/api/v1/mailboxes/:mailboxId/images", async (c) => {
	const url = remoteImageUrl(c.req.query("url") ?? "");
	const image = url ? await loadMailImage(c.env.BUCKET, url) : null;
	// A picture that cannot be had answers with no picture: the reader sees it failed (it has no width) and shows the
	// sender's alt text in its place, with no failed request in the console. An answer that kept the box would be blank.
	return new Response(image?.body ?? null, {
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
