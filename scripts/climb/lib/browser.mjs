/** Shared browser steps for the gates. */

const LIST_OF_FOLDER = { inbox: "inbox", snoozed: "later", archive: "done", trash: "trash", spam: "junk", sent: "sent", outbox: "sent", draft: "drafts" };

/** A folder's list narrowed to the fixture mailbox, by the URL the app links it with. */
export const inboxPath = (app, folder = "inbox") => `/${LIST_OF_FOLDER[folder]}?${new URLSearchParams({ mailbox: app.mailbox })}`;

export async function openInbox(page, app, folder = "inbox") {
	await page.goto(`${app.baseUrl}${inboxPath(app, folder)}`);
	await page.locator("[data-email-id]").first().waitFor({ timeout: 20_000 });
}

/** Text currently announced by live regions and toasts, to tell a new message from what was already there. */
export function liveTexts(page) {
	return page.evaluate(() => [...document.querySelectorAll("[role=status], [role=alert], [aria-live], [role=region]")]
		.flatMap((element) => (element.innerText ?? "").split("\n"))
		.map((line) => line.trim())
		.filter(Boolean));
}

/** Answer the first matching non-GET mailbox request with `status` after `delayMs`, and report when it was answered. */
export async function failNext(page, matches, { status = 500, delayMs = 0 } = {}) {
	let answeredAt = null;
	let seen = null;
	const handler = async (route) => {
		const request = route.request();
		if (seen || request.method() === "GET" || !matches(request)) return route.fallback();
		seen = `${request.method()} ${new URL(request.url()).pathname}`;
		if (delayMs) await new Promise((done) => setTimeout(done, delayMs));
		await route.fulfill({ status, contentType: "application/json", body: JSON.stringify({ error: "Forced failure (climb gate)" }) });
		answeredAt = Date.now();
	};
	await page.route("**/api/v1/mailboxes/**", handler);
	return { answeredAt: () => answeredAt, request: () => seen };
}

/** Poll `check` every 25 ms until it returns true or the deadline passes; resolve with the time it became true. */
export async function until(check, timeoutMs) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await check()) return Date.now();
		await new Promise((done) => setTimeout(done, 25));
	}
	return null;
}
