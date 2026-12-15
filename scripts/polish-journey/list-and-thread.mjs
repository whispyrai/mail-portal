// 1-2. The list and the thread order.
import { detail, record, formatFailure, delay } from "./harness.mjs";
import { shot, overflowGeometry, openInbox, readRows } from "./page.mjs";

// ---------------------------------------------------------------------------
// 1. LIST
// ---------------------------------------------------------------------------

export async function verifyList(page, baseUrl, name) {
	const item = "01-list";
	try {
		await openInbox(page, baseUrl);
		await delay(500);
		const shots = [shot(name, item, "rows")];
		await page.screenshot({ path: shots[0], fullPage: false });

		const rows = await readRows(page);
		detail(`${name} rows ${JSON.stringify(rows, null, 1)}`);
		const problems = [];
		if (rows.length < 6) problems.push(`only ${rows.length} rows rendered`);

		const marketing = rows.find((r) => r.id === "c-marketing");
		const thread = rows.find((r) => r.id === "t-thread-m4");
		const attach = rows.find((r) => r.id === "c-attach");
		const named = rows.find((r) => r.id === "c-named");
		const noreply = rows.find((r) => r.id === "c-noreply");
		const long = rows.find((r) => r.id === "c-long");

		if (marketing?.sender !== "Bright Mail Weekly") {
			problems.push(`display-name sender wrong: ${marketing?.sender}`);
		}
		if (!marketing?.snippet) {
			problems.push("styled-email snippet is empty");
		} else if (/<[a-z/]|\{|\}|max-width|#2563eb|font-family|display:/i.test(marketing.snippet)) {
			problems.push(`styled-email snippet carries markup/CSS: "${marketing.snippet}"`);
		}
		if (/&[a-zA-Z]+;|&#\d+;/.test(marketing?.snippet ?? "")) {
			problems.push(`styled-email snippet shows an undecoded HTML entity: "${marketing?.snippet}"`);
		}
		if (!/Save 30% on annual plans/.test(marketing?.snippet ?? "")) {
			problems.push(`styled-email snippet lost its prose: "${marketing?.snippet}"`);
		}
		if (noreply?.sender !== "Acmecloud") {
			problems.push(`no-reply sender is "${noreply?.sender}", expected a domain-derived name`);
		}
		if (/no-?reply/i.test(noreply?.sender ?? "")) {
			problems.push(`no-reply sender leaked the local part: "${noreply?.sender}"`);
		}
		if (!attach?.hasPaperclip) problems.push("attachment row shows no paperclip");
		if (marketing?.hasPaperclip) problems.push("non-attachment row shows a paperclip");
		if (thread?.threadBadge !== "4") {
			problems.push(`thread count badge missing: ${JSON.stringify(thread?.threadBadge)}`);
		}
		if (named?.sender !== "Ada Lovelace") problems.push(`named sender wrong: ${named?.sender}`);
		for (const row of rows) {
			if (!row.date) problems.push(`row ${row.id} has no date`);
			if (row.scrollWidth > row.rowWidth + 1) {
				problems.push(`row ${row.id} overflows horizontally (${row.scrollWidth} > ${row.rowWidth})`);
			}
		}
		if (!long?.subject?.startsWith("Rollout window confirmed")) {
			problems.push(`long subject row lost its subject: "${long?.subject}"`);
		}

		const geometry = await overflowGeometry(page);
		if (geometry.document > geometry.viewport) {
			problems.push(`page scrolls horizontally ${JSON.stringify(geometry)}`);
		}

		// Hover action cluster, desktop only (pointer: fine).
		if (name === "desktop") {
			const row = page.locator("[data-email-id]").first();
			const before = await page.evaluate(() => {
				const first = document.querySelector("[data-email-id]");
				const cluster = first?.querySelector("div.flex.shrink-0.items-center:last-child");
				return cluster ? getComputedStyle(cluster).display : "missing";
			});
			await row.hover();
			await delay(400);
			const hoverShot = shot(name, item, "hover");
			await page.screenshot({ path: hoverShot });
			shots.push(hoverShot);
			const after = await page.evaluate(() => {
				const first = document.querySelector("[data-email-id]");
				const buttons = Array.from(first?.querySelectorAll("button") ?? []);
				return buttons
					.filter((b) => b.getAttribute("aria-label") && !b.hasAttribute("data-row-open"))
					.map((b) => ({
						label: b.getAttribute("aria-label"),
						visible: b.getBoundingClientRect().width > 0 && b.getBoundingClientRect().height > 0,
					}));
			});
			detail(`${name} hover cluster before=${before} after=${JSON.stringify(after)}`);
			if (!after.some((b) => b.visible)) problems.push("hover revealed no row actions on desktop");
		}

		// Rows must stay readable at the default ~400px list pane: open one.
		if (name === "desktop") {
			await page.locator("[data-row-open]").nth(3).click();
			await delay(1_200);
			const paneShot = shot(name, item, "list-pane-400");
			await page.screenshot({ path: paneShot });
			shots.push(paneShot);
			const paneRows = await readRows(page);
			const paneWidth = await page.evaluate(
				() => document.querySelector("section[aria-label='Message list']")?.getBoundingClientRect().width ?? 0,
			);
			detail(`${name} list pane width ${paneWidth}`);
			for (const row of paneRows) {
				if (row.scrollWidth > row.rowWidth + 1) {
					problems.push(`row ${row.id} overflows in the ${Math.round(paneWidth)}px pane`);
				}
			}
			if (Math.abs(paneWidth - 400) > 2) {
				detail(`${name} NOTE list pane defaulted to ${paneWidth}px, not 400px`);
			}
			await page.goBack({ waitUntil: "domcontentloaded" }).catch(() => {});
		}

		record(item, name, problems.length === 0 ? "PASS" : "FAIL", problems.length === 0
			? "Rows show their senders, subjects, snippets and times; display-name and domain-derived senders correct; styled snippet is clean prose; named attachment icon only where applicable; thread badge 4; no row or page overflow"
			: problems.join(" | "), shots);
	} catch (error) {
		const failShot = shot(name, item, "error");
		await page.screenshot({ path: failShot, fullPage: true }).catch(() => {});
		record(item, name, "FAIL", `threw: ${formatFailure(error)}`, [failShot]);
	}
}

// ---------------------------------------------------------------------------
// 2. THREAD ORDER
// ---------------------------------------------------------------------------

export async function verifyThreadOrder(page, baseUrl, name) {
	const item = "02-thread-order";
	try {
		await openInbox(page, baseUrl);
		await page.locator("[data-row-open]", { hasText: "Quarterly launch decision" }).first().click();
		await page.getByRole("heading", { name: "Quarterly launch decision" }).waitFor({ timeout: 20_000 });
		await delay(1_500);
		const shots = [shot(name, item, "thread")];
		await page.screenshot({ path: shots[0] });

		const layout = await page.evaluate(() => {
			const scroller = document.querySelector("#inline-compose-host")?.parentElement;
			const nodes = Array.from(document.querySelectorAll("[data-conversation-message-id]"));
			return {
				order: nodes.map((n) => n.dataset.conversationMessageId),
				tops: nodes.map((n) => n.getBoundingClientRect().top),
				expanded: nodes
					.filter((n) => !n.querySelector("button[aria-label='Collapse message']") ? false : true)
					.map((n) => n.dataset.conversationMessageId),
				scrollTop: scroller?.scrollTop ?? -1,
				scrollHeight: scroller?.scrollHeight ?? -1,
				clientHeight: scroller?.clientHeight ?? -1,
				newestTop: nodes.at(-1)?.getBoundingClientRect().top ?? null,
				scrollerTop: scroller?.getBoundingClientRect().top ?? null,
				scrollerBottom: scroller?.getBoundingClientRect().bottom ?? null,
			};
		});
		detail(`${name} thread layout ${JSON.stringify(layout)}`);

		const problems = [];
		const expectedOrder = ["t-thread-m1", "t-thread-m2", "t-thread-m3", "t-thread-m4"];
		if (JSON.stringify(layout.order) !== JSON.stringify(expectedOrder)) {
			problems.push(`DOM order is ${JSON.stringify(layout.order)}, expected oldest-first ${JSON.stringify(expectedOrder)}`);
		}
		for (let index = 1; index < layout.tops.length; index += 1) {
			if (layout.tops[index] <= layout.tops[index - 1]) {
				problems.push(`visual order broken at index ${index}: ${JSON.stringify(layout.tops)}`);
			}
		}
		if (!layout.expanded.includes("t-thread-m4")) {
			problems.push("newest message is not expanded");
		}
		const newestVisible = await page.evaluate(() => {
			const newest = document.querySelector("[data-conversation-message-id='t-thread-m4']");
			const scroller = document.querySelector("#inline-compose-host")?.parentElement;
			if (!newest || !scroller) return null;
			const a = newest.getBoundingClientRect();
			const b = scroller.getBoundingClientRect();
			return { top: a.top, bottom: a.bottom, viewTop: b.top, viewBottom: b.bottom };
		});
		detail(`${name} newest visibility ${JSON.stringify(newestVisible)}`);
		if (newestVisible && (newestVisible.top >= newestVisible.viewBottom || newestVisible.bottom <= newestVisible.viewTop)) {
			problems.push(`newest message is outside the visible conversation area ${JSON.stringify(newestVisible)}`);
		}
		// Bodies render inside per-message iframes, so the text lives in a frame.
		const frameTexts = [];
		for (const frame of page.frames()) {
			if (frame === page.mainFrame()) continue;
			frameTexts.push(await frame.evaluate(() => document.body?.innerText ?? "").catch(() => ""));
		}
		detail(`${name} frame texts ${JSON.stringify(frameTexts.map((t) => t.slice(0, 120)))}`);
		if (!frameTexts.some((text) => /MESSAGE FOUR NEWEST/.test(text))) {
			problems.push(`newest message body is not rendered in any frame; frames: ${JSON.stringify(frameTexts.map((t) => t.slice(0, 60)))}`);
		}

		record(item, name, problems.length === 0 ? "PASS" : "FAIL", problems.length === 0
			? "m1..m4 oldest-first in DOM and by bounding-box top; newest expanded and inside the scroller viewport"
			: problems.join(" | "), shots);
	} catch (error) {
		const failShot = shot(name, item, "error");
		await page.screenshot({ path: failShot, fullPage: true }).catch(() => {});
		record(item, name, "FAIL", `threw: ${formatFailure(error)}`, [failShot]);
	}
}
