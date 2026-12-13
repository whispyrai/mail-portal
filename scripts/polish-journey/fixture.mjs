// The seeded conversations and the routes that serve them.
import { mailboxId, detail, delay } from "./harness.mjs";

// ---------------------------------------------------------------------------
// Seeded conversations
// ---------------------------------------------------------------------------

const LONG_SUBJECT =
	"Rollout window confirmed for the multi-region failover rehearsal including the read-replica cutover, the DNS propagation soak and the post-incident review scheduling for every affected regional operations team";

/**
 * Snippets are handed over exactly as a naive server projection would emit them:
 * raw HTML including a <style> head. A clean row therefore proves the client
 * strips non-prose rather than proving the fixture was pre-cleaned.
 */
const MARKETING_RAW_SNIPPET =
	'<style type="text/css">.wrap{max-width:600px}.btn{background:#2563eb;color:#fff;padding:12px 20px}@media only screen and (max-width:600px){.btn{display:block!important}}</style>' +
	'<div class="wrap"><span class="btn">Save 30% on annual plans this week only &mdash; ends Friday.</span></div>';

export const MARKETING_TAIL = "TAIL LINE BELOW THE MARKETING IMAGES";

const MARKETING_BODY = [
	"<style type=\"text/css\">",
	"body{margin:0;font-family:Helvetica,Arial,sans-serif;background:#f4f5f7}",
	".wrap{max-width:600px;margin:0 auto;background:#ffffff}",
	".btn{display:inline-block;background:#2563eb;color:#ffffff;padding:12px 20px;border-radius:6px}",
	"@media only screen and (max-width:600px){.btn{display:block!important;width:100%!important}}",
	"</style>",
	'<div class="wrap">',
	'<img alt="Marketing hero" src="https://cdn.brightmail.example/hero.svg" style="width:100%">',
	"<h1>Your July product update is here</h1>",
	"<p>Save 30% on annual plans this week only.</p>",
	'<img alt="Marketing tracker" src="https://cdn.brightmail.example/pixel.png" width="1" height="1">',
	// Mixed source: the relative src can never load, the srcset can.
	'<img alt="Marketing mixed" src="/journey-relative-fallback.png" srcset="https://cdn.brightmail.example/mixed.svg 1x">',
	// Same shape one level out: the surviving candidate is a sibling <source>.
	'<picture><source srcset="https://cdn.brightmail.example/picture.svg 1x">',
	'<img alt="Marketing picture" src="/journey-relative-fallback.png"></picture>',
	// A source the picture can never select: nothing draws, so this img stays hidden rather than an empty alt box.
	'<picture><source media="not all" srcset="https://cdn.brightmail.example/ineligible.svg 1x">',
	'<img alt="Marketing ineligible" src="/journey-relative-fallback.png"></picture>',
	`<p>${MARKETING_TAIL}</p>`,
	"</div>",
].join("");

const threadMessages = [
	{
		id: "t-thread-m1",
		sender: "ada@calculus.example",
		sender_name: "Ada Lovelace",
		date: "2026-07-20T09:00:00.000Z",
		body: "<p>MESSAGE ONE OLDEST: shall we lock the launch date this week?</p>",
	},
	{
		id: "t-thread-m2",
		sender: mailboxId,
		sender_name: "Playwright Operator",
		date: "2026-07-21T09:00:00.000Z",
		body: "<p>MESSAGE TWO: I can do any day after the 10th.</p>",
	},
	{
		id: "t-thread-m3",
		sender: "ada@calculus.example",
		sender_name: "Ada Lovelace",
		date: "2026-07-22T09:00:00.000Z",
		body: "<p>MESSAGE THREE: the 12th works for engineering.</p>",
	},
	{
		id: "t-thread-m4",
		sender: "grace@partner.example",
		sender_name: "Grace Hopper",
		date: "2026-07-23T09:00:00.000Z",
		body: "<p>MESSAGE FOUR NEWEST: agreed, let us lock the launch for the 12th.</p>",
	},
].map((message) => ({
	...message,
	conversation_id: "t-thread",
	thread_id: "t-thread",
	folder_id: "inbox",
	subject: "Quarterly launch decision",
	recipient: mailboxId,
	read: true,
	body_external: false,
	attachments: [],
}));

const conversations = [
	{
		id: "c-marketing",
		conversation_id: "t-marketing",
		thread_id: "t-marketing",
		folder_id: "inbox",
		subject: "Your July product update is here",
		sender: "news@brightmail.example",
		sender_name: "Bright Mail Weekly",
		participant_names: "Bright Mail Weekly",
		recipient: mailboxId,
		date: "2026-07-26T09:00:00.000Z",
		read: false,
		body: null,
		body_external: true,
		snippet: MARKETING_RAW_SNIPPET,
		has_attachments: false,
		thread_count: 1,
		thread_unread_count: 1,
		attachments: [],
	},
	{
		...threadMessages[3],
		participant_names: "Ada Lovelace, Grace Hopper, Playwright Operator",
		participants: "ada@calculus.example, grace@partner.example",
		snippet: "MESSAGE FOUR NEWEST: agreed, let us lock the launch for the 12th.",
		has_attachments: false,
		thread_count: 4,
		thread_unread_count: 0,
	},
	{
		id: "c-attach",
		conversation_id: "t-attach",
		thread_id: "t-attach",
		folder_id: "inbox",
		subject: "Signed contract attached",
		sender: "legal@northwind.example",
		sender_name: "Northwind Legal",
		participant_names: "Northwind Legal",
		recipient: mailboxId,
		date: "2026-07-24T15:20:00.000Z",
		read: true,
		body: "<p>Please countersign the attached contract before Friday.</p>",
		body_external: false,
		snippet: "<p>Please countersign the attached contract before Friday.</p>",
		has_attachments: true,
		thread_count: 1,
		attachments: [
			{
				id: "contract-pdf",
				filename: "northwind-contract.pdf",
				mimetype: "application/pdf",
				size: 20_480,
				disposition: "attachment",
			},
		],
	},
	{
		id: "c-named",
		conversation_id: "t-named",
		thread_id: "t-named",
		folder_id: "inbox",
		subject: "Coffee next week?",
		sender: "ada@calculus.example",
		sender_name: "Ada Lovelace",
		participant_names: "Ada Lovelace",
		recipient: mailboxId,
		date: "2026-07-23T08:05:00.000Z",
		read: true,
		body: "<p>Are you free Tuesday afternoon?</p>",
		body_external: false,
		snippet: "Are you free Tuesday afternoon?",
		has_attachments: false,
		thread_count: 1,
		attachments: [],
	},
	{
		id: "c-noreply",
		conversation_id: "t-noreply",
		thread_id: "t-noreply",
		folder_id: "inbox",
		subject: "Your invoice 4417 is ready",
		sender: "no-reply@notifications.acmecloud.example",
		sender_name: null,
		participant_names: null,
		participants: null,
		recipient: mailboxId,
		date: "2026-07-22T06:00:00.000Z",
		read: true,
		body: "<p>View your July statement online.</p>",
		body_external: false,
		snippet: "View your July statement online.",
		has_attachments: false,
		thread_count: 1,
		attachments: [],
	},
	{
		id: "c-long",
		conversation_id: "t-long",
		thread_id: "t-long",
		folder_id: "inbox",
		subject: LONG_SUBJECT,
		sender: "ops@verylongsubject.example",
		sender_name: "Operations Desk",
		participant_names: "Operations Desk",
		recipient: mailboxId,
		date: "2026-07-21T11:30:00.000Z",
		read: true,
		body: "<p>Rollout window confirmed.</p>",
		body_external: false,
		snippet: "Rollout window confirmed for every affected regional operations team.",
		has_attachments: false,
		thread_count: 1,
		attachments: [],
	},
];

const byId = new Map();
for (const conversation of conversations) byId.set(conversation.id, conversation);
for (const message of threadMessages) if (!byId.has(message.id)) byId.set(message.id, message);

const threads = new Map([
	["t-thread", threadMessages],
	...conversations
		.filter((conversation) => conversation.thread_id !== "t-thread")
		.map((conversation) => [conversation.thread_id, [conversation]]),
]);
// Rows and links name the conversation; its id reads as the conversation's newest message, as the mailbox answers it.
for (const [conversationId, messages] of threads) if (!byId.has(conversationId)) byId.set(conversationId, messages.at(-1));

/**
 * Fixtures only the folder-list, message-metadata, thread and body reads. Every
 * other request - mutations, outbound deliveries, folders, settings - reaches
 * the real local runtime so send, undo and folder creation stay genuine.
 */
export async function installFixture(page, counters) {
	const prefix = `/api/v1/mailboxes/${mailboxId}`;

	// A sender's host is never contacted from the browser; pictures come through the image route.
	await page.route("https://cdn.brightmail.example/**", async (route) => {
		counters.direct += 1;
		await route.fulfill({ status: 204 });
	});

	// The Inbox's first pages as the list engine answers them: the fixture rows under Needs You.
	const needsYou = conversations.map((row) => ({ ...row, mailboxId, latest_at: row.date, rank: 1 }));
	await page.route("**/api/v1/inbox*", (route) => route.fulfill({
		json: { "needs-you": { items: needsYou, total: needsYou.length, nextCursor: null }, waiting: { items: [], total: 0, nextCursor: null }, "new-senders": { items: [], total: 0, nextCursor: null }, senders: { items: [], nextCursor: null } },
	}));
	await page.route("**/api/v1/search*", (route) => route.fulfill({
		json: { items: conversations.map((email) => ({ mailboxId, email, rank: 0 })), total: conversations.length, filters: null, nextCursor: null },
	}));

	await page.route("**/api/v1/mailboxes/**", async (route) => {
		const request = route.request();
		const path = decodeURIComponent(new URL(request.url()).pathname);
		if (request.method() === "GET" && path === `${prefix}/images`) {
			const url = new URL(request.url()).searchParams.get("url") ?? "";
			const picture = {
				"mixed.svg": ["mixed", 480, 180, "#15803d", "MIXED SRCSET LOADED"],
				"picture.svg": ["picture", 440, 160, "#b45309", "PICTURE SOURCE LOADED"],
				"hero.svg": ["hero", 600, 320, "#2563eb", "HERO IMAGE LOADED"],
				"ineligible.svg": ["ineligible", 300, 120, "#000", ""],
			}[url.split("/").pop()];
			if (!picture) {
				counters.tracker += 1;
				await route.fulfill({ status: 404 });
				return;
			}
			const [counter, width, height, fill, text] = picture;
			counters[counter] += 1;
			// The hero answers late, so the frame can only fit it by following the reflow.
			if (counter === "hero") await delay(600);
			await route.fulfill({
				status: 200,
				contentType: "image/svg+xml",
				body: `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="${width}" height="${height}" fill="${fill}"/><text x="30" y="${height / 2}" fill="#fff" font-size="24">${text}</text></svg>`,
			});
			return;
		}
		if (request.method() !== "GET") {
			detail(`fixture passthrough ${request.method()} ${path}`);
			await route.continue();
			return;
		}
		if (path === `${prefix}/emails`) {
			const folderId = new URL(request.url()).searchParams.get("folder");
			if (folderId && folderId !== "inbox") {
				await route.continue();
				return;
			}
			await route.fulfill({
				status: 200,
				contentType: "application/json",
				body: JSON.stringify({ emails: conversations, totalCount: conversations.length }),
			});
			return;
		}
		if (path === `${prefix}/search`) {
			await route.fulfill({
				status: 200,
				contentType: "application/json",
				body: JSON.stringify({ emails: conversations, totalCount: conversations.length }),
			});
			return;
		}
		if (path === `${prefix}/emails/c-marketing/body`) {
			await route.fulfill({ status: 200, contentType: "text/plain", body: MARKETING_BODY });
			return;
		}
		const threadMatch = path.match(new RegExp(`^${prefix}/threads/([^/]+)$`));
		if (threadMatch && threads.has(threadMatch[1])) {
			await route.fulfill({
				status: 200,
				contentType: "application/json",
				body: JSON.stringify(threads.get(threadMatch[1])),
			});
			return;
		}
		const emailMatch = path.match(new RegExp(`^${prefix}/emails/([^/]+)$`));
		if (emailMatch && byId.has(emailMatch[1])) {
			await route.fulfill({
				status: 200,
				contentType: "application/json",
				body: JSON.stringify(byId.get(emailMatch[1])),
			});
			return;
		}
		await route.continue();
	});
}
