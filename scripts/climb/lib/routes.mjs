/** Every screen a person can reach, as paths on a running app (G15 layout, G17 accessibility). */
export function screens(app) {
	const mailbox = `/mailbox/${encodeURIComponent(app.mailbox)}`;
	const englishId = Object.entries(app.ids).find(([messageId]) => messageId.startsWith("body-newsletter"))?.[1];
	const arabicId = app.ids["arabic-0@climb.example"];
	return [
		{ name: "login", path: "/login", signedOut: true },
		{ name: "account recovery", path: "/account/recover", signedOut: true },
		{ name: "landing", path: "/landing", signedOut: true },
		{ name: "home", path: "/" },
		{ name: "global today", path: "/today" },
		{ name: "meaning", path: "/meaning" },
		{ name: "mailboxes", path: "/mailboxes" },
		{ name: "mailbox index", path: mailbox },
		{ name: "today", path: `${mailbox}/today` },
		{ name: "inbox", path: `${mailbox}/emails/inbox` },
		{ name: "sent", path: `${mailbox}/emails/sent` },
		{ name: "people", path: `${mailbox}/people` },
		{ name: "attachments", path: `${mailbox}/attachments` },
		{ name: "automations", path: `${mailbox}/automations` },
		{ name: "settings", path: `${mailbox}/settings` },
		{ name: "search", path: `${mailbox}/search?q=newsletter` },
		{ name: "open message (English)", path: `${mailbox}/open/${englishId}` },
		{ name: "open message (Arabic)", path: `${mailbox}/open/${arabicId}` },
		{ name: "admin AI cost", path: "/admin/ai-cost" },
		{ name: "admin mailboxes", path: "/admin/mailboxes" },
		{ name: "admin users", path: "/admin/users" },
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
