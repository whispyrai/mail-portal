// The structured message on a real-v3 snapshot, in Chromium and WebKit, at 1440×900 and 390×844, light and dark,
// written in Arabic and in English: the sign-off and signature stay whole through typing, Select All, Undo and a From
// change; owner blanks take Tab, typing and Backspace; a message to many people carries its fields as chips into each
// copy. node scripts/climb/s2-message-parts.mjs <snapshots> <out>   (CLIMB_GATES_REAL_SNAPSHOT=1, CLIMB_BRAND=wiser)
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createContext } from "./lib/context.mjs";
import { readManifest } from "./lib/render-corpus.mjs";
import { ensureBuild, sessionCookie, startApp } from "./lib/runtime.mjs";
import { snapshotState } from "./lib/state.mjs";

const [snapshots, out] = process.argv.slice(2);
const brand = process.env.CLIMB_BRAND ?? "wiser";
const port = Number(process.env.CLIMB_GATES_PORT ?? 5581);
const engines = (process.env.CLIMB_ENGINES ?? "chromium,webkit").split(",");
const manifest = readManifest(snapshots, brand);
// The account with the most mailboxes, so From can change to one with another signature.
const account = manifest.accounts.filter(({ active }) => active).sort((a, b) => (b.mailboxes?.length ?? 0) - (a.mailboxes?.length ?? 0))[0];
const shots = join(out, "screens");
mkdirSync(shots, { recursive: true, mode: 0o700 });
const ctx = createContext({ evidence: shots, log: console.error });
await ensureBuild(console.error);
const state = await snapshotState(snapshots, brand);
const app = await startApp({ stateDir: state.dir, port, snapshotJwtSecret: manifest.runtime.secrets.JWT_SECRET });

const WORDS = {
	ar: { body: "شكراً على وقتك امبارح، السعر النهائي 1,200 جنيه ورقمي +20 10 0000 0000", blanks: ["الميعاد", "العنوان"], filled: "الخميس", subject: "عرض ", email: "سارة" },
	en: { body: "Thanks for your time yesterday, the final price is EGP 1,200 and my number is +20 10 0000 0000", blanks: ["the time", "the address"], filled: "Thursday", subject: "Offer for ", email: "Sara" },
};
const count = (locator) => locator.count();

async function paste(editor, html) {
	await editor.evaluate((element, value) => {
		const data = new DataTransfer();
		data.setData("text/html", value);
		data.setData("text/plain", element.textContent ?? "");
		element.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
	}, html);
}

async function walk({ engine, width, height, scheme, lang }) {
	const name = `${engine}-${width}-${scheme}-${lang}`;
	const words = WORDS[lang];
	const { page, context } = await ctx.page({ ...app, cookie: await sessionCookie(app.baseUrl, account) }, {
		engine, width, height, colorScheme: scheme, ...(width < 500 ? { isMobile: true, hasTouch: true } : {}),
	});
	const shot = (step) => page.screenshot({ path: join(shots, `${name}-${step}.png`) });
	try {
		await page.goto(app.baseUrl + "/inbox");
		await page.getByRole("button", { name: "Compose", exact: true }).filter({ visible: true }).first().click();
		const editor = page.locator('[contenteditable="true"][aria-label="Message body"]');
		const signature = editor.locator("[data-signature-view]");
		const signOff = editor.locator('p[data-mail-part="sign-off"]');
		await signature.waitFor();
		const whole = async (step) => {
			assert.equal(await count(signature), 1, `${name} ${step}: one signature`);
			assert.ok(await count(signOff) <= 1, `${name} ${step}: at most one sign-off`);
		};
		await whole("open");

		// Written in the language of the run: a code-written sign-off follows it.
		await editor.locator("p").first().click();
		await page.keyboard.type(words.body);
		if (await count(signOff)) assert.equal(await signOff.getAttribute("dir"), lang === "ar" ? "rtl" : "ltr", `${name}: the sign-off reads in the message's language`);
		assert.equal(await editor.locator("p").first().getAttribute("dir"), lang === "ar" ? "rtl" : "ltr");
		await shot("1-written");

		// Select All takes what is written, never the parts; Undo brings the words back. A writer pauses after typing
		// (the editor groups edits made within half a second into one Undo step).
		const written = await editor.locator("p").first().innerText();
		await page.waitForTimeout(600);
		await page.keyboard.press("ControlOrMeta+a");
		await page.keyboard.press("Backspace");
		await whole("select all + delete");
		assert.equal((await editor.locator("p").first().innerText()).trim(), "");
		await page.keyboard.press("ControlOrMeta+z");
		await whole("undo");
		assert.equal(await editor.locator("p").first().innerText(), written, `${name}: Undo brings the writing back`);

		// Owner blanks: Tab to the first, type, Tab on (what was typed becomes words), Backspace takes an empty one whole.
		await editor.locator("p").first().click();
		await page.keyboard.press("End");
		const blank = (label) => `<span data-mail-owner-blank="${label}">${label}</span>`;
		await paste(editor, `<p>${blank(words.blanks[0])} ${blank(words.blanks[1])}</p>`);
		const status = page.getByRole("status").filter({ hasText: /blanks? left/ });
		await status.filter({ hasText: "2 blanks left" }).waitFor();
		await shot("2-blanks");
		await page.keyboard.press("Tab");
		await page.keyboard.type(words.filled);
		await page.keyboard.press("Tab");
		await page.keyboard.press("Backspace");
		await status.waitFor({ state: "detached" }).catch(async () => assert.fail(`${name}: blanks left after filling one and deleting one: ${await status.innerText()}`));
		assert.match(await editor.innerText(), new RegExp(words.filled));
		await whole("blanks");
		await shot("3-blanks-done");

		// From another mailbox: its signature replaces this one, never beside it.
		const before = await signature.innerText();
		const from = page.getByRole("combobox", { name: "From" });
		if (await from.count()) {
			await from.click();
			const options = page.getByRole("option");
			const choices = await options.count();
			for (let index = 0; index < choices; index++) {
				if (await options.nth(index).getAttribute("aria-selected") === "true") continue;
				await options.nth(index).click();
				break;
			}
			// The new mailbox's signature arrives from the server; a mailbox with the same signature leaves it as it was.
			await page.waitForFunction((was) => document.querySelector("[data-signature-view]")?.innerText !== was, before, { timeout: 5_000 }).catch(() => undefined);
			await whole("from change");
			const after = await signature.innerText();
			// Undo takes back the writer's last edit (the deleted blank), never the new mailbox's signature; Redo restores it.
			await editor.evaluate((element) => element.focus());
			await page.keyboard.press("ControlOrMeta+z");
			await whole("undo after from change");
			assert.equal(await signature.innerText(), after, `${name}: Undo never brings back the old mailbox's signature`);
			await page.keyboard.press("ControlOrMeta+Shift+z");
			await status.waitFor({ state: "detached" });
			await shot("4-from");
		}

		// To many people: a field is a chip in the subject and the message, and each copy reads its person's value.
		await page.getByRole("button", { name: "To many people", exact: true }).click();
		await page.getByLabel("Recipients").fill(`email,name\nsara@example.com,${words.email}\nadel@example.com,Adel`);
		await page.getByRole("status").filter({ hasText: "2 people will get it" }).waitFor();
		const subject = page.getByRole("textbox", { name: "Subject" });
		await subject.click();
		await page.keyboard.type(words.subject);
		await page.getByRole("button", { name: "name", exact: true }).click();
		await editor.locator("p").first().click();
		await page.keyboard.press("Home");
		await page.getByRole("button", { name: "name", exact: true }).click();
		assert.equal(await count(page.locator("[data-mail-field]")), 0, `${name}: fields are drawn as chips, not their HTML`);
		await shot("5-bulk");
		await page.getByRole("button", { name: "Review and send", exact: true }).click();
		const dialog = page.getByRole("dialog");
		await dialog.locator("iframe").first().waitFor();
		const copy = dialog.locator("article").filter({ hasText: "sara@example.com" });
		assert.match(await copy.locator("p").nth(1).innerText(), new RegExp(`${words.subject.trim()}.*${words.email}`), `${name}: the subject's field is filled`);
		const frameText = await copy.frameLocator("iframe").locator("body").innerText();
		assert.match(frameText, new RegExp(words.email), `${name}: the message's field is filled`);
		assert.doesNotMatch(frameText, /\{\{|\}\}/u, `${name}: no field key reaches a copy`);
		assert.equal(await count(copy.frameLocator("iframe").locator("[data-mail-field]")), 0, `${name}: a copy carries the value as words, not the field's markup`);
		// The dialog fades in: the screen is judged once it has settled.
		await dialog.evaluate((element) => Promise.all(element.getAnimations({ subtree: true }).map((animation) => animation.finished)));
		await page.waitForTimeout(300);
		await shot("6-bulk-review");
		console.log(`${name}: pass`);
	} catch (error) {
		await shot("failure").catch(() => undefined);
		throw error;
	} finally {
		await context.close();
	}
}

const failures = [];
try {
	for (const engine of engines) for (const [width, height] of [[1440, 900], [390, 844]]) for (const scheme of ["light", "dark"]) for (const lang of ["ar", "en"]) {
		await walk({ engine, width, height, scheme, lang }).catch((error) => failures.push(`${engine}-${width}-${scheme}-${lang}: ${error.message}`));
	}
} finally {
	await ctx.close();
	await app.stop();
}
for (const failure of failures) console.error(`FAIL ${failure}`);
process.exitCode = failures.length ? 1 : 0;
