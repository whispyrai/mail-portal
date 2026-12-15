// The fixture mail (selected, reply, CID, hostile, viewer-layout, wide) and the routes that serve it.
import { mailboxId, detail, delay } from "./harness.mjs";

export const selectedId = "selected-external";
export const replyId = "older-external";
const threadId = "email-body-thread";
export const subject = "Quarterly launch decision";
export const selectedPreview = "SELECTED PREVIEW MUST NEVER REPLACE THE COMPLETE MESSAGE";
const replyPreview = "OLDER PREVIEW MUST NEVER REPLACE THE COMPLETE MESSAGE";
export const selectedFullBody = "AUTHORITATIVE SELECTED BODY FOR FORWARDING";
export const replyFullBody = "AUTHORITATIVE OLDER MESSAGE BODY";
const cidContentId = "inline-proof@example.com";
export const cidAttachmentId = "inline-proof";
const cidSrcsetOnlyContentId = "srcset-only@example.com";
export const cidSrcsetOnlyAttachmentId = "srcset-only";
export const remoteTailLine = "TAIL LINE BELOW THE REMOTE BANNER";
export const hostileId = "hostile-inline-metadata";
const hostileThreadId = "hostile-inline-metadata-thread";
export const hostileSubject = "Hostile metadata switch";
export const hostileBody = "SAFE HOSTILE METADATA MESSAGE";
export const viewerLayoutId = "viewer-layout-single";
const viewerLayoutThreadId = "viewer-layout-thread";
export const viewerLayoutSubject = "Viewer layout regression";
// Wrapped the way some senders lay out mail: a viewport-tall box that scrolls
// or clips its own content. In an auto-sized frame the viewport is the frame,
// so this pinned every such message at the frame's 100px starting height.
const viewerLayoutBody = `<div style="height: 100vh; overflow-y: auto">${Array.from(
	{ length: 24 },
	(_, index) => `<p>Viewer layout line ${index + 1}: the complete message remains readable in conversation scroll order.</p>`,
).join("")}</div>`;
export const wideMailId = "viewer-layout-wide";
const wideMailThreadId = "viewer-layout-wide-thread";
export const wideMailSubject = "Verify your login";
export const wideMailCode = "246810";
export const wideMailTail = "WIDE MAIL TAIL LINE";
// Shaped like most transactional mail: a fixed 600px table centred in a fluid
// one, wider than any phone. The frame clips its own overflow, so unless the
// body is fitted to the frame the right side of every line is unreachable.
const wideMailBody = `<table width="100%" cellpadding="0" cellspacing="0" style="background:#eeeeee"><tr><td align="center">
<table width="600" cellpadding="0" cellspacing="0" style="width:600px;background:#ffffff"><tr><td style="padding:32px;text-align:center">
<p style="font-size:14px;letter-spacing:3px;color:#f54e00">SIGN-IN CHECK</p>
<h1 style="font-size:36px">Is this you signing in?</h1>
<p style="font-size:16px">Someone asked to sign in to your workspace. Type this number to go on:</p>
<p style="font-size:40px;letter-spacing:12px;background:#f0f0f0;padding:16px">${wideMailCode}</p>
<p style="font-size:18px">Not you? Ignore this message and your workspace stays locked.</p>
<p>${wideMailTail}</p>
</td></tr></table></td></tr></table>`;
const cidPng = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
	"base64",
);

function fixtureEmail({ id, sender, date, preview }) {
	return {
		id,
		conversation_id: threadId,
		thread_id: threadId,
		folder_id: "inbox",
		subject,
		sender,
		recipient: mailboxId,
		date,
		read: true,
		body: `<p>${preview}</p>`,
		body_external: true,
		attachments: [],
	};
}

export const selectedEmail = {
	...fixtureEmail({
		id: selectedId,
		sender: "alice@example.com",
		date: "2026-07-15T10:00:00.000Z",
		preview: selectedPreview,
	}),
	thread_count: 2,
	thread_unread_count: 0,
	participants: "alice@example.com, bob@example.com",
	snippet: selectedPreview,
};

const olderEmail = fixtureEmail({
	id: replyId,
	sender: "bob@example.com",
	date: "2026-07-14T10:00:00.000Z",
	preview: replyPreview,
});

/** The one Inbox lists the fixture rows under Needs You. */
export async function routeInbox(page, rows) {
	await page.route("**/api/v1/inbox*", (route) => route.fulfill({
		status: 200,
		contentType: "application/json",
		body: JSON.stringify({
			"needs-you": { items: rows.map((row) => ({ ...row, mailboxId, latest_at: row.date, rank: 1 })), total: rows.length, nextCursor: null },
			waiting: { items: [], total: 0, nextCursor: null }, "new-senders": { items: [], total: 0, nextCursor: null }, senders: { items: [], nextCursor: null },
		}),
	}));
}

export async function installMailFixture(page, handleBody) {
	await routeInbox(page, [selectedEmail]);
	const mailboxPrefix = `/api/v1/mailboxes/${mailboxId}`;
	await page.route("**/api/v1/mailboxes/**", async (route) => {
		const request = route.request();
		const path = decodeURIComponent(new URL(request.url()).pathname);
		if (request.method() !== "GET") {
			detail(`fixture continue ${request.method()} ${path}`);
			await route.continue();
			return;
		}
		if (path === `${mailboxPrefix}/emails/${selectedId}/body`) {
			detail(`fixture handle selected body ${path}`);
			await handleBody({ route, messageId: selectedId });
			return;
		}
		if (path === `${mailboxPrefix}/emails/${replyId}/body`) {
			detail(`fixture handle older body ${path}`);
			await handleBody({ route, messageId: replyId });
			return;
		}
		if (path === `${mailboxPrefix}/emails/${selectedId}` || path === `${mailboxPrefix}/emails/${threadId}`) {
			detail(`fixture fulfill metadata ${path}`);
			await route.fulfill({
				status: 200,
				contentType: "application/json",
				body: JSON.stringify(selectedEmail),
			});
			return;
		}
		if (path === `${mailboxPrefix}/threads/${threadId}`) {
			detail(`fixture fulfill thread ${path}`);
			await route.fulfill({
				status: 200,
				contentType: "application/json",
				body: JSON.stringify([selectedEmail, olderEmail]),
			});
			return;
		}
		detail(`fixture continue GET ${path}`);
		await route.continue();
	});
}

export async function installViewerLayoutFixture(page) {
	const mailboxPrefix = `/api/v1/mailboxes/${mailboxId}`;
	const email = {
		id: viewerLayoutId,
		conversation_id: viewerLayoutThreadId,
		thread_id: viewerLayoutThreadId,
		folder_id: "inbox",
		subject: viewerLayoutSubject,
		sender: "contact@wiserchat.ai",
		recipient: mailboxId,
		date: "2026-07-19T10:44:00.000Z",
		read: true,
		body: viewerLayoutBody,
		body_external: false,
		attachments: [],
		thread_count: 1,
		thread_unread_count: 0,
		participants: "contact@wiserchat.ai",
		snippet: "Viewer layout line 1",
	};
	const wideEmail = {
		...email,
		id: wideMailId,
		conversation_id: wideMailThreadId,
		thread_id: wideMailThreadId,
		subject: wideMailSubject,
		date: "2026-07-19T10:45:00.000Z",
		body: wideMailBody,
		snippet: "Security request",
	};
	await routeInbox(page, [wideEmail, email]);
	const json = (route, body) => route.fulfill({
		status: 200,
		contentType: "application/json",
		body: JSON.stringify(body),
	});
	await page.route("**/api/v1/mailboxes/**", async (route) => {
		const request = route.request();
		const path = decodeURIComponent(new URL(request.url()).pathname);
		if (request.method() !== "GET") {
			await route.continue();
			return;
		}
		for (const fixture of [email, wideEmail]) {
			if (path === `${mailboxPrefix}/emails/${fixture.id}` || path === `${mailboxPrefix}/emails/${fixture.thread_id}`) {
				await json(route, fixture);
				return;
			}
			if (path === `${mailboxPrefix}/threads/${fixture.thread_id}`) {
				await json(route, [fixture]);
				return;
			}
		}
		await route.continue();
	});
}

export async function installCidFixture(page, counters) {
	const mailboxPrefix = `/api/v1/mailboxes/${mailboxId}`;
	const cidEmail = {
		...selectedEmail,
		thread_count: 1,
		attachments: [
			{
				id: cidAttachmentId,
				filename: "inline-proof.png",
				mimetype: "image/png",
				size: cidPng.byteLength,
				content_id: `<${cidContentId.toUpperCase()}>`,
				disposition: "inline",
			},
			{
				id: cidSrcsetOnlyAttachmentId,
				filename: "srcset-only.png",
				mimetype: "image/png",
				size: cidPng.byteLength,
				content_id: cidSrcsetOnlyContentId,
				disposition: "inline",
			},
			{
				id: "unreferenced-inline",
				filename: "private.png",
				mimetype: "image/png",
				size: cidPng.byteLength,
				content_id: "unreferenced@example.com",
				disposition: "inline",
			},
		],
	};
	const hostileEmail = {
		...fixtureEmail({
			id: hostileId,
			sender: "hostile-metadata@example.com",
			date: "2026-07-16T10:00:00.000Z",
			preview: "HOSTILE METADATA PREVIEW",
		}),
		conversation_id: hostileThreadId,
		thread_id: hostileThreadId,
		subject: hostileSubject,
		thread_count: 1,
		attachments: [
			{
				id: null,
				filename: "null-id.png",
				mimetype: "image/png",
				size: cidPng.byteLength,
				content_id: "null-id@example.com",
				disposition: "inline",
			},
			{
				id: "x".repeat(10_000),
				filename: {},
				mimetype: 3,
				size: cidPng.byteLength,
				content_id: [],
				disposition: "inline",
			},
		],
	};
	await routeInbox(page, [cidEmail, hostileEmail]);
	// The browser must never reach a sender's host itself: every remote picture goes through the image route.
	await page.route(/^https?:\/\/[^/]+\.example\//u, async (route) => {
		counters.direct += 1;
		await route.fulfill({ status: 204 });
	});
	await page.route("**/relative-remote.png", async (route) => {
		counters.relativeRemote += 1;
		await route.fulfill({ status: 204 });
	});
	await page.route("**/api/v1/mailboxes/**", async (route) => {
		const request = route.request();
		const path = decodeURIComponent(new URL(request.url()).pathname);
		if (request.method() !== "GET") {
			await route.continue();
			return;
		}
		if (path === `${mailboxPrefix}/emails/${selectedId}/body`) {
			await route.fulfill({
				status: 200,
				contentType: "text/plain",
				body: [
					"<p>Authenticated CID image:</p>",
					`<img alt="CID render proof" src="CID:${cidContentId.toUpperCase()}" style="width:24px;height:24px">`,
					`<img alt="CID srcset only" srcset="CID:${cidSrcsetOnlyContentId.toUpperCase()} 1x">`,
					'<img alt="Remote tracker" src="https://tracker.example/pixel.png">',
					'<img alt="Remote banner" src="https://banner.example/banner.svg">',
					'<img alt="Insecure remote" src="http://insecure.example/pixel.png">',
					'<img alt="Relative remote" src="/relative-remote.png">',
					`<p>${remoteTailLine}</p>`,
				].join(""),
			});
			return;
		}
		if (path === `${mailboxPrefix}/emails/${selectedId}` || path === `${mailboxPrefix}/emails/${threadId}`) {
			await route.fulfill({
				status: 200,
				contentType: "application/json",
				body: JSON.stringify(cidEmail),
			});
			return;
		}
		if (path === `${mailboxPrefix}/emails/${hostileId}/body`) {
			await route.fulfill({
				status: 200,
				contentType: "text/plain",
				body: `<p>${hostileBody}</p>`,
			});
			return;
		}
		if (path === `${mailboxPrefix}/emails/${hostileId}` || path === `${mailboxPrefix}/emails/${hostileThreadId}`) {
			await route.fulfill({
				status: 200,
				contentType: "application/json",
				body: JSON.stringify(hostileEmail),
			});
			return;
		}
		if (path === `${mailboxPrefix}/threads/${threadId}`) {
			await route.fulfill({
				status: 200,
				contentType: "application/json",
				body: JSON.stringify([cidEmail]),
			});
			return;
		}
		if (path === `${mailboxPrefix}/threads/${hostileThreadId}`) {
			await route.fulfill({
				status: 200,
				contentType: "application/json",
				body: JSON.stringify([hostileEmail]),
			});
			return;
		}
		if (path === `${mailboxPrefix}/images`) {
			const url = new URL(request.url()).searchParams.get("url");
			counters.proxied.push(url);
			// Answers well after the frame's first measure, so the frame can only fit the banner by following the
			// document as it reflows.
			if (url?.includes("banner")) await delay(600);
			await route.fulfill({
				status: 200,
				contentType: url?.includes("banner") ? "image/svg+xml" : "image/png",
				body: url?.includes("banner") ? '<svg xmlns="http://www.w3.org/2000/svg" width="600" height="400"><rect width="600" height="400" fill="#2563eb"/></svg>' : cidPng,
			});
			return;
		}
		if (path === `${mailboxPrefix}/emails/${selectedId}/attachments/${cidAttachmentId}`) {
			counters.referenced += 1;
			await route.fulfill({
				status: 200,
				contentType: "image/png",
				body: cidPng,
			});
			return;
		}
		if (path === `${mailboxPrefix}/emails/${selectedId}/attachments/${cidSrcsetOnlyAttachmentId}`) {
			counters.srcsetOnly += 1;
			await route.fulfill({
				status: 200,
				contentType: "image/png",
				body: cidPng,
			});
			return;
		}
		if (path.includes("/attachments/unreferenced-inline")) {
			counters.unreferenced += 1;
			await route.fulfill({
				status: 200,
				contentType: "image/png",
				body: cidPng,
			});
			return;
		}
		await route.continue();
	});
}
