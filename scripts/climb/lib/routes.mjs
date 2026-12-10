/** Every screen a person can reach, as paths on a running app (G15 layout, G17 accessibility). */
export function screens(app) {
	const mailbox = `/mailbox/${encodeURIComponent(app.mailbox)}`;
	const englishId = Object.entries(app.ids).find(([messageId]) => messageId.startsWith("body-newsletter"))?.[1];
	const arabicId = app.ids["arabic-0@climb.example"];
	return [
		{ name: "login", path: "/login", signedOut: true },
		{ name: "account recovery", path: "/account/recover/request", signedOut: true },
		{ name: "all inboxes", path: "/inbox" },
		{ name: "all inboxes waiting on them", path: "/inbox?tab=waiting" },
		{ name: "later", path: "/later" },
		{ name: "inbox", path: `${mailbox}/inbox` },
		{ name: "inbox waiting on them", path: `${mailbox}/inbox?tab=waiting` },
		{ name: "sent", path: `${mailbox}/sent` },
		{ name: "search", path: "/search?q=newsletter" },
		{ name: "files", path: "/search?q=pdf&tab=files" },
		...["account", "writing", "notifications", "appearance", "rules", "connections"].map((tab) => ({ name: `settings ${tab}`, path: `/settings/${tab}` })),
		...["people", "shared-mailboxes", "company", "ai-usage", "alerts"].map((tab) => ({ name: `team ${tab}`, path: `/team/${tab}` })),
		{ name: "bulk send", path: `${mailbox}/bulk` },
		{ name: "open message (English)", path: `${mailbox}/open/${englishId}` },
		{ name: "open message (Arabic)", path: `${mailbox}/open/${arabicId}` },
		{ name: "not found", path: "/no-such-page" },
	];
}

/** Open a screen in its own context, signed in unless the screen is for signed-out people, and let it settle. */
export async function openScreen(ctx, app, screen, viewport) {
	const { page, context } = await ctx.page(app, viewport);
	if (screen.signedOut) await context.clearCookies();
	await page.goto(`${app.baseUrl}${screen.path}`, { waitUntil: "load" });
	await page.waitForTimeout(1_500);
	return { page, context };
}
