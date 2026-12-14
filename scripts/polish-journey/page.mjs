// Page helpers the scenarios share: observing, shots, rows, the thread and the composer.
import { join, resolve } from "node:path";
import { artifactDirectory, runStamp, detail, formatFailure, delay } from "./harness.mjs";

export function observe(page, scenario) {
	page.on("console", (message) => {
		if (message.type() === "error") detail(`${scenario} console error ${message.text()}`);
	});
	page.on("pageerror", (error) => detail(`${scenario} page error ${formatFailure(error)}`));
}

export function shot(name, item, suffix) {
	return join(artifactDirectory, `polish-journey-${runStamp}-${name}-${item}-${suffix}.png`);
}

export async function overflowGeometry(page) {
	return page.evaluate(() => ({
		viewport: window.innerWidth,
		document: document.scrollingElement?.scrollWidth ?? 0,
	}));
}

export async function openInbox(page, baseUrl) {
	await page.goto(`${baseUrl}/inbox`, { waitUntil: "domcontentloaded" });
	await page.locator("[data-email-id]").first().waitFor({ timeout: 20_000 });
}

/** Everything one row actually renders, read from the DOM rather than a guess. */
export async function readRows(page) {
	return page.evaluate(() =>
		Array.from(document.querySelectorAll("[data-email-id]")).map((row) => {
			const open = row.querySelector("[data-row-open]");
			const sender = open?.parentElement?.previousElementSibling;
				const content = open?.firstElementChild;
			const time = row.querySelector("time");
			return {
				id: row.getAttribute("data-email-id"),
				sender: sender?.querySelector("button")?.textContent?.trim() ?? "",
				threadBadge: sender?.querySelector('[aria-label$=" messages"]')?.textContent?.trim(),
				hasPaperclip: Boolean(row.querySelector('[role="img"][aria-label="Has attachments"]')),
				date: time?.textContent?.trim() ?? "",
				dateTime: time?.getAttribute("datetime") ?? "",
				subject: content?.firstElementChild?.textContent?.trim() ?? "",
				snippet: content?.children[1]?.textContent?.trim() ?? "",
				rowWidth: row.getBoundingClientRect().width,
				scrollWidth: row.scrollWidth,
			};
		}),
	);
}

// ---------------------------------------------------------------------------
// 3. INLINE REPLY
// ---------------------------------------------------------------------------

export async function openThread(page, baseUrl) {
	await openInbox(page, baseUrl);
	await page.locator("[data-row-open]", { hasText: "Quarterly launch decision" }).first().click();
	await page.getByRole("heading", { name: "Quarterly launch decision" }).waitFor({ timeout: 20_000 });
	await delay(1_200);
}

export async function clickThreadAction(page, label) {
	const direct = page.getByRole("button", { name: label, exact: true });
	if (await direct.count()) {
		await direct.first().click();
		return;
	}
	await page.getByRole("button", { name: "More actions" }).click();
	// A menu on desktop, a sheet of buttons on the phone.
	await page.getByRole("menuitem", { name: label, exact: true }).or(page.getByRole("group", { name: "This Conversation" }).getByRole("button", { name: label, exact: true })).click();
}

export async function clickReply(page) {
	await clickThreadAction(page, "Reply");
}

/** Escape, then answer the discard prompt if one appears. */
export async function dismissComposer(page) {
	await page.keyboard.press("Escape").catch(() => {});
	await delay(700);
	const discard = page.getByRole("button", { name: /^Discard changes$/i }).first();
	if (await discard.count()) await discard.click().catch(() => {});
	await delay(500);
}

export async function inlineComposerGeometry(page) {
	return page.evaluate(() => {
		const host = document.getElementById("inline-compose-host");
		if (!host) return { hosted: false };
		const editor = host.querySelector("[aria-label='Message body']");
		const messages = Array.from(document.querySelectorAll("[data-conversation-message-id]"));
		const newest = messages.at(-1);
		const hostBox = host.getBoundingClientRect();
		return {
			hosted: true,
			hasComposer: host.childElementCount > 0,
			hasEditor: Boolean(editor),
			editorFocused: document.activeElement === editor || Boolean(editor?.contains(document.activeElement)),
			activeElement: document.activeElement?.getAttribute("aria-label")
				?? document.activeElement?.tagName ?? null,
			editorHtml: editor?.innerHTML ?? "",
			// What is written: the sign-off, the signature and any history are the message's parts, not its writing.
			editorText: [...(editor?.childNodes ?? [])].filter((node) =>
				!(node instanceof Element && (node.hasAttribute("data-mail-part") || node.hasAttribute("data-signature-view"))),
			).map((node) => node.textContent).join(""),
			hostTop: hostBox.top,
			hostWidth: hostBox.width,
			hostScrollWidth: host.scrollWidth,
			newestTop: newest?.getBoundingClientRect().top ?? null,
			threadStillVisible: messages.length,
			subjectValue:
				document.querySelector("input[name='subject'], input[aria-label='Subject']")?.value
				?? Array.from(host.querySelectorAll("input")).map((i) => i.value).find((v) => /^Re:/i.test(v))
				?? null,
			overflowingChildren: Array.from(host.querySelectorAll("*"))
				.filter((el) => el.getBoundingClientRect().right > hostBox.right + 1)
				.slice(0, 5)
				.map((el) => ({
					tag: el.tagName,
					cls: String(el.className).slice(0, 60),
					right: el.getBoundingClientRect().right,
					hostRight: hostBox.right,
				})),
		};
	});
}

// ---------------------------------------------------------------------------
// 4. SEND FEEDBACK
// ---------------------------------------------------------------------------

export async function readToasts(page) {
	return page.evaluate(() => Array.from(document.querySelectorAll('[role="region"][aria-label="Notifications"] [data-toast-title]'))
		.flatMap((title) => {
			const toast = title.closest('[role="dialog"]');
			if (!toast?.getClientRects().length || toast.hasAttribute("data-ending-style")) return [];
			return [{
				text: title.textContent?.trim() ?? "",
				buttons: Array.from(toast.querySelectorAll("button")).map((button) => (button.getAttribute("aria-label") ?? button.textContent ?? "").trim()),
			}];
		}));
}

/**
 * Enter a new message through the actual editor. Undo uses the real local delivery queue.
 * Send feedback uses a controlled provider outcome so it can resolve after navigation.
 */
export async function composeRealMessage(page, bodyText, subject) {
	await page.keyboard.press("c");
	await delay(1_500);
	const to = page.getByLabel("To", { exact: true }).first();
	await to.waitFor({ timeout: 10_000 });
	await to.click();
	await to.fill("journey-recipient@example.com");
	await to.press("Enter");
	await delay(300);
	const subjectInput = page.getByLabel("Subject", { exact: true }).first();
	await subjectInput.click();
	await subjectInput.fill(subject);
	const editor = page.locator("[aria-label='Message body']").first();
	await editor.click();
	await page.keyboard.type(bodyText);
	await delay(400);
}

// ---------------------------------------------------------------------------
// 6. KEYBOARD
// ---------------------------------------------------------------------------

/** Focus a row's open button and report what that row is. */
export async function focusRow(page, index) {
	return page.evaluate((rowIndex) => {
		const rows = Array.from(document.querySelectorAll("[data-email-id]"));
		const row = rows[rowIndex];
		const button = row?.querySelector("[data-row-open]");
		button?.focus();
		return {
			rows: rows.length,
			id: row?.getAttribute("data-email-id") ?? null,
			subject: button?.firstElementChild?.firstElementChild?.textContent?.trim() ?? "",
			focused: document.activeElement === button,
		};
	}, index);
}

export async function openedHeadings(page) {
	return page.evaluate(() =>
		Array.from(document.querySelectorAll("h1, h2, h3, [role='heading']"))
			.map((heading) => heading.textContent?.trim())
			.filter(Boolean)
			.slice(0, 12),
	);
}

export async function keyboardTargetId(page) {
	return page.evaluate(() => {
		const row = Array.from(document.querySelectorAll("[data-email-id]")).find((r) =>
			r.querySelector(".ring-inset") !== null,
		);
		return row?.getAttribute("data-email-id") ?? null;
	});
}
