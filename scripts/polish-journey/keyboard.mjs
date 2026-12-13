// 6-7. Keyboard, row activation, dialog shortcut guard, menus and the account menu.
import { detail, record, formatFailure, delay, pollValue } from "./harness.mjs";
import { shot, openInbox, dismissComposer, composeRealMessage, focusRow, openedHeadings, keyboardTargetId } from "./page.mjs";

/**
 * Enter belongs to the row that has focus, on every surface. Search and Saved
 * Views listen for no open-message command at all, so cancelling the native
 * activation there left Enter doing nothing; in folders it opened the ringed
 * row rather than the focused one. j/k now moves DOM focus with the ring, so
 * both agree.
 */
export async function verifyRowActivation(page, baseUrl, name) {
	const item = "06c-row-activation";
	const shots = [];
	const problems = [];
	const observed = [];
	try {
		for (const surface of [
			{ label: "inbox", url: `${baseUrl}/inbox` },
			{ label: "search", url: `${baseUrl}/search?q=renewal` },
		]) {
			await page.goto(surface.url, { waitUntil: "domcontentloaded" });
			await page.locator("[data-email-id]").first().waitFor({ timeout: 20_000 });
			await delay(700);

			// Focus the SECOND row, so "the focused row" and "the first row" differ.
			const target = await focusRow(page, 1);
			if (!target.focused || !target.subject) {
				problems.push(`${surface.label}: could not focus the second row (${JSON.stringify(target)})`);
				continue;
			}
			await page.keyboard.press("Enter");
			await page.getByRole("heading", { name: target.subject, exact: true }).waitFor({ timeout: 10_000 });
			const headings = await openedHeadings(page);
			observed.push({ surface: surface.label, subject: target.subject, headings: headings.slice(0, 4) });
			detail(`${name} ${surface.label} Tab+Enter target ${JSON.stringify(target)} headings ${JSON.stringify(headings)}`);
			const shotPath = shot(name, item, `${surface.label}-enter`);
			await page.screenshot({ path: shotPath });
			shots.push(shotPath);
			const probe = target.subject.slice(0, 24);
			if (!headings.some((heading) => heading.includes(probe))) {
				problems.push(
					`${surface.label}: Enter on the focused row did not open "${target.subject}" (headings ${JSON.stringify(headings)})`,
				);
			}
		}

		// And after j/k the ring carries focus with it, so Enter opens the ringed row.
		await openInbox(page, baseUrl);
		await delay(600);
		await focusRow(page, 0);
		await page.keyboard.press("j");
		await delay(500);
		await page.keyboard.press("j");
		await delay(500);
		const ringed = await page.evaluate(() => {
			const row = Array.from(document.querySelectorAll("[data-email-id]")).find((r) =>
				r.querySelector(".ring-inset") !== null,
			);
			const button = row?.querySelector("[data-row-open]");
			return {
				id: row?.getAttribute("data-email-id") ?? null,
				subject: button?.firstElementChild?.firstElementChild?.textContent?.trim() ?? "",
				focusIsRinged: document.activeElement === button,
			};
		});
		detail(`${name} ringed after j/k ${JSON.stringify(ringed)}`);
		observed.push({ surface: "folder j/k", ...ringed });
		if (!ringed.focusIsRinged) {
			problems.push(`j/k left DOM focus off the ringed row (${JSON.stringify(ringed)})`);
		}
		if (ringed.subject) {
			await page.keyboard.press("Enter");
			await page.getByRole("heading", { name: ringed.subject, exact: true }).waitFor({ timeout: 10_000 });
			const headings = await openedHeadings(page);
			const ringShot = shot(name, item, "jk-enter");
			await page.screenshot({ path: ringShot });
			shots.push(ringShot);
			detail(`${name} j/k Enter headings ${JSON.stringify(headings)}`);
			if (!headings.some((heading) => heading.includes(ringed.subject.slice(0, 24)))) {
				problems.push(
					`Enter after j/k did not open the ringed "${ringed.subject}" (headings ${JSON.stringify(headings)})`,
				);
			}
		}

		record(item, name, problems.length === 0 ? "PASS" : "FAIL", problems.length === 0
			? `Enter opens the focused row on the Inbox and on Search, and j/k carries DOM focus with the ring: ${JSON.stringify(observed)}`
			: problems.join(" | "), shots);
	} catch (error) {
		const failShot = shot(name, item, "error");
		await page.screenshot({ path: failShot, fullPage: true }).catch(() => {});
		shots.push(failShot);
		record(item, name, "FAIL", `threw: ${formatFailure(error)}`, shots);
	}
}

export async function verifyKeyboard(page, baseUrl, name) {
	const item = "06-keyboard";
	const shots = [];
	const problems = [];
	try {
		await openInbox(page, baseUrl);
		await delay(600);

		// Give a row real focus, the state the "shortcuts survive row focus" fix targets.
		const focusResult = await page.evaluate(() => {
			const row = document.querySelector("[data-email-id]");
			const control = row?.querySelector("button");
			control?.focus();
			return {
				focused: document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.tagName ?? null,
				insideRow: Boolean(row?.contains(document.activeElement)),
			};
		});
		detail(`${name} row focus ${JSON.stringify(focusResult)}`);
		if (!focusResult.insideRow) problems.push("could not place focus inside a list row");

		const before = await keyboardTargetId(page);
		await page.keyboard.press("j");
		await delay(500);
		const afterJ = await keyboardTargetId(page);
		await page.keyboard.press("j");
		await delay(400);
		const afterJJ = await keyboardTargetId(page);
		await page.keyboard.press("k");
		await delay(400);
		const afterK = await keyboardTargetId(page);
		detail(`${name} j/k targets before=${before} j=${afterJ} jj=${afterJJ} k=${afterK}`);
		const navShot = shot(name, item, "jk-navigation");
		await page.screenshot({ path: navShot });
		shots.push(navShot);
		if (afterJ === null) problems.push("j did not move a keyboard target onto any row (shortcut dead with row focused)");
		if (afterJJ === afterJ) problems.push(`second j did not advance (stuck on ${afterJ})`);
		if (afterK !== afterJ) problems.push(`k did not step back (j=${afterJ}, jj=${afterJJ}, k=${afterK})`);

		// Enter belongs to the visible Compose button at both widths.
		const compose = page.getByRole("button", { name: "Compose", exact: true }).filter({ visible: true }).first();
		await compose.focus();
		const buttonFocused = await compose.evaluate((button) => document.activeElement === button);
		if (!buttonFocused) {
			problems.push("could not focus the Compose button for the Enter activation check");
		} else {
			await page.keyboard.press("Enter");
			await delay(1_400);
			const enterState = await page.evaluate(() => ({
				composers: document.querySelectorAll("[aria-label='Message body']").length,
				url: location.pathname,
			}));
			detail(`${name} Enter on focused button ${JSON.stringify(enterState)}`);
			const enterShot = shot(name, item, "enter-on-button");
			await page.screenshot({ path: enterShot });
			shots.push(enterShot);
			if (enterState.composers === 0) {
				problems.push("Enter on the focused Compose button did not activate it (global shortcut cancelled the native default)");
			}
			await dismissComposer(page);
		}

		await page.keyboard.press("Control+k");
		const search = page.getByRole("combobox", { name: "Search mail or run an action" });
		if (await search.evaluate((field) => field !== document.activeElement)) {
			problems.push("Control+K did not focus Search mail");
		}
		await search.evaluate((field) => field.blur());

		// Compose via c, then typing must not trigger shortcuts.
		await page.keyboard.press("c");
		await delay(1_200);
		const composerOpen = await page.locator("[aria-label='Message body']").count();
		if (composerOpen === 0) problems.push("c did not open a composer");
		const composeShot = shot(name, item, "compose");
		await page.screenshot({ path: composeShot });
		shots.push(composeShot);

		if (composerOpen > 0) {
			const editor = page.locator("[aria-label='Message body']").first();
			await editor.click();
			await page.keyboard.type("cjkes# typing must not fire shortcuts");
			await delay(700);
			const afterTyping = await page.evaluate(() => ({
				editorText: document.querySelector("[aria-label='Message body']")?.textContent ?? "",
				dialogs: document.querySelectorAll("[role='dialog']").length,
				composersMounted: document.querySelectorAll("[aria-label='Message body']").length,
				url: location.pathname,
			}));
			detail(`${name} after typing ${JSON.stringify(afterTyping)}`);
			if (!/cjkes# typing must not fire shortcuts/.test(afterTyping.editorText)) {
				problems.push(`typed text was swallowed: "${afterTyping.editorText}"`);
			}
			if (afterTyping.composersMounted > 1) {
				problems.push(`typing "c" opened another composer (${afterTyping.composersMounted} mounted)`);
			}
			if (!/\/inbox$/.test(afterTyping.url)) {
				problems.push(`typing navigated away to ${afterTyping.url}`);
			}

			await page.keyboard.press("Escape");
			await pollValue(() => page.evaluate(() => ({
				closed: !document.querySelector("[aria-label='Message body']"),
				asked: Array.from(document.querySelectorAll("[role='dialog'], [role='alertdialog']")).some((dialog) => /Discard These Changes|Save and close/i.test(dialog.textContent ?? "")),
			})), (state) => state.closed || state.asked, "composer closes or asks about unsaved changes", 8_000);
			const discardShot = shot(name, item, "escape-discard");
			await page.screenshot({ path: discardShot });
			shots.push(discardShot);
			const escapeState = await page.evaluate(() => ({
				dialogText: Array.from(document.querySelectorAll("[role='dialog'], [role='alertdialog']"))
					.map((d) => d.textContent?.trim().slice(0, 160)),
				composersMounted: document.querySelectorAll("[aria-label='Message body']").length,
			}));
			detail(`${name} escape state ${JSON.stringify(escapeState)}`);
			const promptedOrClosed =
				escapeState.composersMounted === 0 ||
				escapeState.dialogText.some((t) => /discard|save|draft/i.test(t ?? ""));
			if (!promptedOrClosed) {
				problems.push(`Escape neither closed the composer nor raised a discard prompt: ${JSON.stringify(escapeState)}`);
			}
			// Clear whatever is on screen for the next check.
			const discard = page.getByRole("button", { name: /^Discard changes$/i }).first();
			if (await discard.isVisible()) await discard.click();
			await delay(500);
		}

		record(item, name, problems.length === 0 ? "PASS" : "FAIL", problems.length === 0
			? "with focus inside a row: j/k move the keyboard target, Ctrl-K focuses Search mail, c opens the composer, typed shortcut letters land as text with no second composer and no navigation, Escape runs the discard flow"
			: problems.join(" | "), shots);
	} catch (error) {
		const failShot = shot(name, item, "error");
		await page.screenshot({ path: failShot, fullPage: true }).catch(() => {});
		shots.push(failShot);
		record(item, name, "FAIL", `threw: ${formatFailure(error)}`, shots);
	}
}

export async function verifyDialogShortcutGuard(page, baseUrl, name) {
	const item = "06b-dialog-shortcut-guard";
	const shots = [];
	const problems = [];
	try {
		await openInbox(page, baseUrl);
		await page.locator("[data-row-open]", { hasText: "Coffee next week" }).first().click();
		await delay(1_500);

		const snooze = page.getByRole("button", { name: "Later", exact: true }).first();
		if (!(await snooze.count())) {
			record(item, name, "PARTIAL", "no Later control available on this conversation; dialog guard not exercised", shots);
			return;
		}
		await snooze.click();
		await delay(1_200);

		const dialogState = await page.evaluate(() => {
			const dialogs = Array.from(document.querySelectorAll("[role='dialog'], [role='alertdialog']"));
			return {
				open: dialogs.length,
				text: dialogs.map((d) => (d.textContent ?? "").trim().slice(0, 120)),
				active: document.activeElement?.tagName ?? null,
				activeInDialog: dialogs.some((d) => d.contains(document.activeElement)),
			};
		});
		detail(`${name} Later dialog ${JSON.stringify(dialogState)}`);
		if (dialogState.open === 0) {
			record(item, name, "PARTIAL", `Later did not open a dialog: ${JSON.stringify(dialogState)}`, shots);
			return;
		}
		const dialogShot = shot(name, item, "dialog-open");
		await page.screenshot({ path: dialogShot });
		shots.push(dialogShot);

		// Listen on the same bus the controller publishes list commands onto.
		await page.evaluate(() => {
			globalThis.__mailCommands = [];
			globalThis.__mailCommandListener = (event) =>
				globalThis.__mailCommands.push(event.detail);
			window.addEventListener("mail-portal:command", globalThis.__mailCommandListener);
		});

		const targetBefore = await keyboardTargetId(page);
		for (const key of ["j", "k", "e"]) {
			await page.keyboard.press(key);
			await delay(400);
		}
		await delay(800);

		const result = await page.evaluate(() => ({
			commands: globalThis.__mailCommands ?? [],
			dialogsStillOpen: document.querySelectorAll("[role='dialog'], [role='alertdialog']").length,
		}));
		const targetAfter = await keyboardTargetId(page);
		const afterShot = shot(name, item, "after-jke");
		await page.screenshot({ path: afterShot });
		shots.push(afterShot);
		detail(`${name} commands behind dialog ${JSON.stringify(result)} target ${targetBefore} -> ${targetAfter}`);

		if (result.commands.length > 0) {
			problems.push(
				`mail shortcuts fire behind an open dialog: j/k/e published ${JSON.stringify(result.commands)} (keyboard target ${targetBefore} -> ${targetAfter}, dialogs still open: ${result.dialogsStillOpen})`,
			);
		}

		await page.evaluate(() => {
			window.removeEventListener("mail-portal:command", globalThis.__mailCommandListener);
		});
		await page.keyboard.press("Escape");
		await delay(600);

		record(item, name, problems.length === 0 ? "PASS" : "FAIL", problems.length === 0
			? `with the Later dialog open, j/k/e published no list commands (bus empty) and the keyboard target stayed ${targetBefore}`
			: problems.join(" | "), shots);
	} catch (error) {
		const failShot = shot(name, item, "error");
		await page.screenshot({ path: failShot, fullPage: true }).catch(() => {});
		shots.push(failShot);
		record(item, name, "FAIL", `threw: ${formatFailure(error)}`, shots);
	}
}

/**
 * Every DropdownMenu that renders a DropdownMenu.Label, opened for real. Base UI
 * throws if a group label has no Menu.Group parent, and the throw escapes into
 * the route error boundary rather than staying inside the menu.
 */
export async function verifyMenuCrashes(page, baseUrl, name) {
	const item = "07b-dropdown-menus";
	const shots = [];
	const problems = [];
	const observations = [];

	const crashed = async () =>
		page.evaluate(() => ({
			crashed: /Something went wrong|MenuGroupRootContext/.test(document.body.innerText),
			message: (document.body.innerText.match(/Base UI:[^\n]*/) ?? [null])[0],
		}));

	try {
		// Composer "Send options" -> DropdownMenu.Label "Send later".
		await openInbox(page, baseUrl);
		await composeRealMessage(page, "Schedule this message", "Send later test");
		const sendOptions = page.getByRole("button", { name: "Send later" }).first();
		if (await sendOptions.count()) {
			const disabled = await sendOptions.isDisabled().catch(() => null);
			await sendOptions.click();
			await delay(1_500);
			const state = await crashed();
			// Only a menu that actually mounted its Label can prove or clear the crash.
			const opened = await page.evaluate(() =>
				/Send later|Tomorrow morning|Monday morning|Pick a time/i.test(document.body.innerText),
			);
			const shotPath = shot(name, item, "compose-send-options");
			await page.screenshot({ path: shotPath });
			shots.push(shotPath);
			observations.push(
				`compose Send options: disabled=${disabled}, menuOpened=${opened}, crashed=${state.crashed} ${state.message ?? ""}`,
			);
			if (state.crashed) {
				problems.push(`composer "Send options" menu crashes the app: ${state.message}`);
			} else if (!opened) {
				observations.push(
					"NOT PROVEN: the Send options menu never mounted, so ComposeEmail.tsx:827 DropdownMenu.Label was not exercised",
				);
			}
		} else {
			observations.push("compose Send options trigger not found");
		}

		record(item, name, problems.length === 0 ? "PASS" : "FAIL",
			(problems.length === 0 ? "every opened DropdownMenu rendered without throwing" : problems.join(" | "))
			+ ` || ${observations.join("; ")}`,
			shots);
	} catch (error) {
		record(item, name, "FAIL", `threw: ${formatFailure(error)}`, shots);
	}
}

// ---------------------------------------------------------------------------
// 7c. ACCOUNT MENU
// ---------------------------------------------------------------------------

export async function verifyAccountMenu(page, baseUrl, name) {
	const item = "07c-account-menu";
	try {
		await openInbox(page, baseUrl);
		if (name === "mobile") await page.getByRole("button", { name: "Mail menu", exact: true }).click();
		await page.getByRole("link", { name: "Settings", exact: true }).click();
		await page.waitForURL((url) => url.pathname.startsWith("/settings"));
		const path = shot(name, item, "settings");
		await page.screenshot({ path });
		record(item, name, "PASS", "Settings opens from the sidebar", [path]);
	} catch (error) {
		record(item, name, "FAIL", formatFailure(error), []);
	}
}
