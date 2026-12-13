// 3. Inline reply, quoted blocks and a reply send attempt.
import { detail, record, formatFailure, delay, pollValue } from "./harness.mjs";
import { shot, overflowGeometry, openThread, clickThreadAction, clickReply, dismissComposer, inlineComposerGeometry, readToasts } from "./page.mjs";

export async function verifyInlineReply(page, baseUrl, name) {
	const item = "03-inline-reply";
	const shots = [];
	try {
		await openThread(page, baseUrl);
		await clickReply(page);
		await delay(1_800);
		const composerShot = shot(name, item, "composer");
		await page.screenshot({ path: composerShot });
		shots.push(composerShot);

		const geometry = await inlineComposerGeometry(page);
		detail(`${name} inline composer ${JSON.stringify(geometry, null, 1)}`);
		const problems = [];
		if (!geometry.hosted) problems.push("inline compose host is missing from the DOM");
		if (!geometry.hasComposer) problems.push("composer did not render into the inline host");
		if (!geometry.hasEditor) problems.push("composer has no message-body editor");
		if (geometry.threadStillVisible < 4) problems.push("thread messages disappeared when the composer opened");
		if (geometry.newestTop !== null && geometry.hostTop <= geometry.newestTop) {
			problems.push(`composer is not at the thread end (hostTop ${geometry.hostTop} <= newestTop ${geometry.newestTop})`);
		}
		if (!geometry.editorFocused) {
			problems.push(`focus is not in the editor; active element is ${geometry.activeElement}`);
		}
		// The reply opens on a clean body: the message being answered is already
		// on screen in the thread right above the composer.
		if (/data-mail-quoted-reply|MESSAGE FOUR NEWEST|wrote:/i.test(geometry.editorHtml)) {
			problems.push(`the composer seeded a quoted original: ${geometry.editorHtml.slice(0, 200)}`);
		}
		if (geometry.editorText.trim()) {
			problems.push(`the reply body is not empty: "${geometry.editorText.trim().slice(0, 120)}"`);
		}
		const subject = geometry.subjectValue ?? (await page.evaluate(() => {
			const inputs = Array.from(document.querySelectorAll("input"));
			return inputs.map((i) => i.value).find((v) => /launch decision/i.test(v)) ?? null;
		}));
		detail(`${name} composer subject "${subject}"`);
		if (subject && !/^Re:\s/i.test(subject)) problems.push(`subject not Re:-prefixed: "${subject}"`);
		if (subject && /Re:\s*Re:/i.test(subject)) problems.push(`subject double-prefixed: "${subject}"`);

		const geo = await overflowGeometry(page);
		if (geo.document > geo.viewport) problems.push(`page overflows horizontally ${JSON.stringify(geo)}`);
		if (geometry.hostScrollWidth > geometry.hostWidth + 1) {
			problems.push(`inline composer overflows its host (${geometry.hostScrollWidth} > ${geometry.hostWidth})`);
		}
		if (geometry.overflowingChildren.length > 0) {
			problems.push(`composer children spill past the host: ${JSON.stringify(geometry.overflowingChildren)}`);
		}

		// Narrowest split the UI allows, desktop only.
		if (name === "desktop") {
			const separator = page.getByRole("separator", { name: "Resize message list" });
			if (await separator.count()) {
				await separator.focus();
				for (let index = 0; index < 24; index += 1) {
					await separator.press("ArrowRight");
				}
				await delay(800);
				const narrowShot = shot(name, item, "narrow-split");
				await page.screenshot({ path: narrowShot });
				shots.push(narrowShot);
				const narrow = await inlineComposerGeometry(page);
				const paneWidths = await page.evaluate(() => ({
					list: document.querySelector("section[aria-label='Message list']")?.getBoundingClientRect().width ?? 0,
					conversation: document.querySelector("section[aria-label='Conversation']")?.getBoundingClientRect().width ?? 0,
				}));
				detail(`${name} narrow split panes ${JSON.stringify(paneWidths)} composer ${JSON.stringify(narrow)}`);
				if (narrow.hostScrollWidth > narrow.hostWidth + 1) {
					problems.push(`at the narrowest split the composer overflows (${narrow.hostScrollWidth} > ${narrow.hostWidth})`);
				}
				if (narrow.overflowingChildren.length > 0) {
					problems.push(`at the narrowest split composer children spill: ${JSON.stringify(narrow.overflowingChildren)}`);
				}
				const narrowGeo = await overflowGeometry(page);
				if (narrowGeo.document > narrowGeo.viewport) {
					problems.push(`narrow split causes page overflow ${JSON.stringify(narrowGeo)}`);
				}
				// Controls must remain reachable, not stacked off the pane.
				const clipped = await page.evaluate(() => {
					const host = document.getElementById("inline-compose-host");
					const section = document.querySelector("section[aria-label='Conversation']");
					if (!host || !section) return [];
					const bounds = section.getBoundingClientRect();
					return Array.from(host.querySelectorAll("button"))
						.filter((b) => {
							const r = b.getBoundingClientRect();
							return r.width > 0 && (r.right > bounds.right + 1 || r.left < bounds.left - 1);
						})
						.map((b) => ({ label: b.textContent?.trim().slice(0, 30), right: b.getBoundingClientRect().right, bound: bounds.right }));
				});
				if (clipped.length > 0) problems.push(`composer buttons clipped at narrow split: ${JSON.stringify(clipped)}`);
				// Restore a normal split for later checks.
				for (let index = 0; index < 24; index += 1) await separator.press("ArrowLeft");
				await delay(400);
			} else {
				detail(`${name} no split separator present; narrow-split check not applicable`);
			}
		}

		// Escape must run the close flow without destroying the thread.
		const closeState = async () => page.evaluate(() => {
			const host = document.getElementById("inline-compose-host");
			const prompts = Array.from(
				document.querySelectorAll("[role='dialog'], [role='alertdialog']"),
			).map((d) => ({
				role: d.getAttribute("role"),
				text: (d.textContent ?? "").trim().slice(0, 200),
				buttons: Array.from(d.querySelectorAll("button")).map((b) => b.textContent?.trim()),
			}));
			return {
				composerGone: (host?.childElementCount ?? 0) === 0,
				messages: document.querySelectorAll("[data-conversation-message-id]").length,
				active: document.activeElement?.getAttribute("data-conversation-message-id")
					?? document.activeElement?.getAttribute("aria-label")
					?? document.activeElement?.tagName ?? null,
				prompts,
				closeButtons: Array.from(host?.querySelectorAll("button") ?? [])
					.map((b) => b.getAttribute("aria-label") ?? b.textContent?.trim())
					.filter(Boolean),
			};
		});

		// Escape from inside the rich-text editor.
		await page.locator("#inline-compose-host [aria-label='Message body']").first().click().catch(() => {});
		await page.keyboard.press("Escape");
		await delay(2_000);
		const escapeFromEditor = await pollValue(closeState, (state) => state.composerGone || state.prompts.some((prompt) => prompt.buttons.includes("Discard changes")), "inline composer closes or asks about unsaved changes", 8_000);
		detail(`${name} escape from editor ${JSON.stringify(escapeFromEditor)}`);

		// Escape from a plain field in the same card, to separate "Escape is not
		// wired on the inline card" from "the editor swallows the key".
		let escapeFromSubject = null;
		if (!escapeFromEditor.composerGone) {
			const subjectField = page.locator("#inline-compose-host").getByLabel("Subject", { exact: true }).first();
			if (await subjectField.count()) {
				await subjectField.click();
				await page.keyboard.press("Escape");
				await delay(2_000);
				escapeFromSubject = await closeState();
				detail(`${name} escape from subject ${JSON.stringify(escapeFromSubject)}`);
			}
		}
		let afterEscape = escapeFromSubject ?? escapeFromEditor;
		if (escapeFromEditor.composerGone) afterEscape = escapeFromEditor;
		const escapeSummary =
			`escape-from-editor closed=${escapeFromEditor.composerGone}` +
			(escapeFromSubject ? `, escape-from-subject closed=${escapeFromSubject.composerGone}` : "");
		detail(`${name} ${escapeSummary}`);
		const escapeShot = shot(name, item, "after-escape");
		await page.screenshot({ path: escapeShot });
		shots.push(escapeShot);

		let closedVia = afterEscape.composerGone ? "escape" : null;
		if (!closedVia && afterEscape.prompts.length > 0) {
			const discard = page.getByRole("button", { name: "Discard changes", exact: true });
			if (await discard.count()) {
				await discard.click();
				await delay(1_500);
				afterEscape = await closeState();
				if (afterEscape.composerGone) closedVia = "escape+discard prompt";
			}
		}
		if (!closedVia) {
			// Fall back to the composer's own close affordance to separate
			// "Escape is not wired" from "the composer cannot be closed at all".
			const close = page.locator("#inline-compose-host").getByRole("button", { name: /^Close compose$/i }).first();
			if (await close.count()) {
				await close.click();
				await delay(1_500);
				const promptState = await closeState();
				if (!promptState.composerGone && promptState.prompts.length > 0) {
					const discard = page.getByRole("button", { name: /^Discard changes$/i }).first();
					if (await discard.count()) {
						await discard.click();
						await delay(1_500);
					}
				}
				afterEscape = await closeState();
				if (afterEscape.composerGone) closedVia = "explicit close button";
			}
		}
		detail(`${name} close resolution via=${closedVia} state=${JSON.stringify(afterEscape)}`);
		const closedShot = shot(name, item, "after-close");
		await page.screenshot({ path: closedShot });
		shots.push(closedShot);

		if (!afterEscape.composerGone) {
			problems.push(`composer could not be closed (Escape and close button both left it mounted); state ${JSON.stringify(afterEscape)}`);
		} else if (closedVia !== "escape" && closedVia !== "escape+discard prompt") {
			problems.push(`Escape did not close the inline composer (${escapeSummary}); only "${closedVia}" did`);
		}
		if (afterEscape.messages < 4) problems.push("closing destroyed the thread view");
		if (afterEscape.composerGone && (afterEscape.active === "BODY" || afterEscape.active === null)) {
			problems.push(`focus was dropped on close (active element ${afterEscape.active})`);
		}

		record(item, name, problems.length === 0 ? "PASS" : "FAIL", problems.length === 0
			? "composer mounts into #inline-compose-host below the newest message, thread stays mounted, editor focused, body clean with no quoted original, subject Re:-prefixed once, no overflow at default or narrowest split, Escape restores focus to the thread"
			: problems.join(" | "), shots);
	} catch (error) {
		const failShot = shot(name, item, "error");
		await page.screenshot({ path: failShot, fullPage: true }).catch(() => {});
		shots.push(failShot);
		record(item, name, "FAIL", `threw: ${formatFailure(error)}`, shots);
	}
}

/**
 * The forwarded original is a marked block: compose seeds it, and signature
 * placement plus AI rewrites navigate by that marker, so the editor schema has
 * to carry it through a real edit. A reply seeds no quote at all - the message
 * being answered is already in the thread above the composer - so the same walk
 * proves its absence survives editing too.
 */
export async function verifyQuotedBlocks(page, baseUrl, name) {
	const item = "03b-quoted-blocks";
	const shots = [];
	const problems = [];
	const observed = [];
	try {
		for (const scenario of [
			{ action: "Forward", marker: "data-mail-forwarded-message", tag: "div", expect: "kept" },
			{ action: "Reply", marker: "data-mail-quoted-reply", tag: null, expect: "absent" },
		]) {
			await openThread(page, baseUrl);
			await clickThreadAction(page, scenario.action);
			await delay(1_500);
			const editor = page.locator("[aria-label='Message body']").first();
			await editor.waitFor({ timeout: 10_000 });
			await editor.click();
			await page.keyboard.type("Confirming the date.");
			await delay(600);

			const state = await page.evaluate((marker) => {
				const body = document.querySelector("[aria-label='Message body']");
				const block = body?.querySelector(`[${marker}]`) ?? null;
				return {
					found: Boolean(block),
					tag: block?.tagName.toLowerCase() ?? null,
					version: block?.getAttribute(marker) ?? null,
					styled: Boolean(block?.getAttribute("style")),
					quotesAnyone: /wrote:|MESSAGE FOUR NEWEST/i.test(body?.textContent ?? ""),
					typedThrough: (body?.textContent ?? "").includes("Confirming the date."),
					html: (body?.innerHTML ?? "").slice(0, 300),
				};
			}, scenario.marker);
			observed.push({ action: scenario.action, ...state, html: undefined });
			detail(`${name} ${scenario.action} marked block ${JSON.stringify(state)}`);
			const blockShot = shot(name, item, scenario.action.toLowerCase());
			await page.screenshot({ path: blockShot });
			shots.push(blockShot);

			if (!state.typedThrough) {
				problems.push(`${scenario.action}: typed text never reached the editor`);
			}
			if (scenario.expect === "absent") {
				if (state.found) {
					problems.push(`${scenario.action}: seeded ${scenario.marker}, which replies must no longer do`);
				}
				if (state.quotesAnyone) {
					problems.push(`${scenario.action}: the original leaked into the reply body ("${state.html}")`);
				}
			} else if (!state.found) {
				problems.push(
					`${scenario.action}: ${scenario.marker} was dropped once the user typed; body starts "${state.html}"`,
				);
			} else {
				if (state.version !== "v1") {
					problems.push(`${scenario.action}: marker value is "${state.version}", expected "v1"`);
				}
				if (state.tag !== scenario.tag) {
					problems.push(`${scenario.action}: marker landed on <${state.tag}>, expected <${scenario.tag}>`);
				}
				if (!state.styled) {
					problems.push(`${scenario.action}: the quote styling was dropped from the marked block`);
				}

				// One Backspace at the block's first character used to unwrap it and
				// take the marker and styling with it.
				await page.evaluate((marker) => {
					const block = document.querySelector(`[${marker}]`);
					const text = block?.querySelector("strong") ?? block;
					const range = document.createRange();
					range.setStart(text.firstChild ?? text, 0);
					range.collapse(true);
					const selection = window.getSelection();
					selection?.removeAllRanges();
					selection?.addRange(range);
				}, scenario.marker);
				await page.keyboard.press("Backspace");
				await delay(500);
				const afterBackspace = await page.evaluate((marker) => {
					const body = document.querySelector("[aria-label='Message body']");
					const block = body?.querySelector(`[${marker}]`) ?? null;
					return { found: Boolean(block), styled: Boolean(block?.getAttribute("style")) };
				}, scenario.marker);
				detail(`${name} ${scenario.action} after Backspace at boundary ${JSON.stringify(afterBackspace)}`);
				if (!afterBackspace.found || !afterBackspace.styled) {
					problems.push(
						`${scenario.action}: Backspace at the block boundary dissolved it (${JSON.stringify(afterBackspace)})`,
					);
				}

				// ...but an explicit select-all still removes it, so the block is
				// protected, not permanent.
				await page.locator("[aria-label='Message body']").first().click();
				await page.keyboard.press("ControlOrMeta+a");
				await page.keyboard.press("Delete");
				await delay(500);
				const afterSelectAll = await page.evaluate((marker) =>
					Boolean(document.querySelector(`[aria-label='Message body'] [${marker}]`)),
				scenario.marker);
				detail(`${name} ${scenario.action} block after select-all delete: ${afterSelectAll}`);
				if (afterSelectAll) {
					problems.push(`${scenario.action}: select-all + Delete could not remove the block`);
				}
			}
			await dismissComposer(page);
		}

		record(item, name, problems.length === 0 ? "PASS" : "FAIL", problems.length === 0
			? `after a real edit the forward keeps <div data-mail-forwarded-message="v1" style> and the reply body stays clean of any quote: ${JSON.stringify(observed)}`
			: problems.join(" | "), shots);
	} catch (error) {
		const failShot = shot(name, item, "error");
		await page.screenshot({ path: failShot, fullPage: true }).catch(() => {});
		shots.push(failShot);
		record(item, name, "FAIL", `threw: ${formatFailure(error)}`, shots);
	}
}

export async function verifyInlineReplySendAttempt(page, baseUrl, name) {
	const item = "04a-inline-reply-send";
	const responses = [];
	const onResponse = (response) => {
		if (response.request().method() !== "POST") return;
		const path = new URL(response.url()).pathname;
		if (/\/emails(\/[^/]+\/(reply|forward))?$/.test(path)) {
			responses.push({ path, status: response.status() });
		}
	};
	page.on("response", onResponse);
	try {
		await openThread(page, baseUrl);
		await clickReply(page);
		await delay(1_500);
		const editor = page.locator("#inline-compose-host [aria-label='Message body']");
		await editor.waitFor({ timeout: 10_000 });
		await editor.click();
		await page.keyboard.type("Locking the 12th. Sent from the polish journey verification.");
		await page.locator("#inline-compose-host").getByRole("button", { name: /^Send$/ }).first().click();
		await delay(3_000);
		const toasts = await readToasts(page);
		const bodyText = await page.locator("body").innerText();
		const errorVisible = /Failed to send|Couldn.t send|not found|Cannot send/i.test(bodyText);
		const shotPath = shot(name, item, "reply-send");
		await page.screenshot({ path: shotPath });
		detail(`${name} inline reply send responses ${JSON.stringify(responses)} toasts ${JSON.stringify(toasts)}`);
		const status = responses[0]?.status;
		if (status === 404) {
			record(item, name, errorVisible ? "PASS" : "FAIL",
				`Reply targeted ${responses[0].path}. The fixture has no stored original, so the verifier expects a 404 and a visible error (${JSON.stringify(toasts)}).`,
				[shotPath]);
		} else {
			record(item, name, status && status < 300 ? "PASS" : "FAIL",
				`inline reply send returned ${JSON.stringify(responses)}; toasts ${JSON.stringify(toasts)}`, [shotPath]);
		}
	} catch (error) {
		record(item, name, "FAIL", `threw: ${formatFailure(error)}`, []);
	} finally {
		page.off("response", onResponse);
		await page.keyboard.press("Escape").catch(() => {});
		await delay(500);
		const discard = page.getByRole("button", { name: /^Discard changes$/i }).first();
		if (await discard.isVisible()) await discard.click();
		await delay(500);
	}
}
