// Run each brand in its own gate runtime with CLIMB_GATES_REAL_SNAPSHOT=1.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createContext } from "./lib/context.mjs";
import { readManifest } from "./lib/render-corpus.mjs";
import { api, delay, deliver, ensureBuild, sessionCookie, startApp } from "./lib/runtime.mjs";
import { fakeSes } from "./lib/practice-ses.mjs";
import { snapshotState } from "./lib/state.mjs";

const [snapshots, out] = process.argv.slice(2);
const brand = process.env.CLIMB_BRAND ?? "wiser";
const port = Number(process.env.CLIMB_GATES_PORT ?? 5461);
const manifest = readManifest(snapshots, brand);
const shots = join(out, "screens");
mkdirSync(shots, { recursive: true, mode: 0o700 });
const ctx = createContext({ evidence: shots, log: console.error });
const appState = await snapshotStateAfterBuild();
const app = await startApp({ stateDir: appState.dir, port, snapshotJwtSecret: manifest.runtime.secrets.JWT_SECRET,
	outbound: { service: fakeSes({ runDir: join(out, `local-ses-${brand}`), site: `http://127.0.0.1:${port}`, domains: "", secret: "local-gates-webhook-secret", delayMs: 200 }) },
});

async function snapshotStateAfterBuild() {
	await ensureBuild(console.error);
	return snapshotState(snapshots, brand);
}

const until = (page, locator, phrase) => locator.getByText(phrase, { exact: true }).waitFor({ timeout: 12_000 });
const route = (box, id) => `/mailbox/${encodeURIComponent(box)}/open/${id}`;
const [box, id] = Object.entries(manifest.keys[brand === "whispyr" ? "rep-price" : "shared-buyer-answered"].emailIds)[0];
const account = manifest.accounts.find(({ email, active }) => active && email === box)
	?? manifest.accounts.find(({ mailboxes, active }) => active && mailboxes?.includes(box));
const first = brand === "whispyr"
	? { greeting: "Hi Mohamed,", body: "Would you have time for a demo to go through pricing?" }
	: { greeting: "أهلاً يا محمود،", body: "ممكن نتكلم عن ميعاد الاستلام؟" };
const note = brand === "whispyr" ? "Which part works for your team?" : "إيه الوقت اللي يناسب فريقك؟";
const draftButton = (page) => page.getByRole("button", { name: "Draft with AI", exact: true });

async function proveArrival(page, shot, width) {
	const from = "support@unrelated.example";
	const subject = `Your WhatsApp Business account is restricted (Arrival check ${width})`;
	await deliver(app.baseUrl, { from, to: box, raw: [
		`From: Meta Business Support <${from}>`, `To: ${box}`, `Subject: ${subject}`,
		`Message-ID: <v11-local-arrival-${width}@unrelated.example>`, "", "Local classification check.", "",
	].join("\r\n") });
	await page.goto(app.baseUrl + `/mailbox/${encodeURIComponent(box)}/suspicious`);
	const row = page.locator("[data-row-open]").filter({ hasText: subject });
	await row.waitFor();
	assert.match(await row.locator("..").innerText(), /Suspected phishing/);
	await shot("suspected-phishing-arrival");
}

async function proveCorrection(page, shot, cookie, width) {
	const { id: failureId, deliveryId } = await api(app.baseUrl, cookie, `/api/v1/mailboxes/${encodeURIComponent(box)}/emails`, { method: "POST", body: {
		to: `bad-${width}@invalid-domain.example`, from: box, subject: `Delivery correction check ${width}`,
		text: "Local delivery correction check.", idempotency_key: crypto.randomUUID(),
	} });
	// The send is an operation; its row says it bounced, and later which send answered it.
	const operation = async (id) => (await api(app.baseUrl, cookie, "/api/v1/operations")).mailboxes[box]?.find((entry) => entry.id === id);
	let before;
	for (let i = 0; i < 25; i++) {
		before = await operation(deliveryId);
		if (before?.state === "failed") break;
		await delay(1_000);
	}
	assert.match(before?.error?.code ?? "", /^bounced/);
	await page.goto(app.baseUrl + route(box, failureId));
	const fix = page.getByRole("button", { name: "Fix and resend", exact: true });
	await fix.waitFor();
	await shot("bounce-before-correction");
	await fix.click();
	const recipient = page.locator("#compose-to");
	await recipient.fill(`delivery-check-${width}@example.com`);
	await recipient.press("Enter");
	const enqueue = page.waitForResponse((response) =>
		response.request().method() === "POST" && new URL(response.url()).pathname.endsWith("/emails"));
	await page.getByRole("button", {name: "Send", exact: true}).last().click();
	const queued = await enqueue;
	assert.equal(queued.request().postDataJSON().corrects_email_id, failureId);
	assert.ok(queued.ok());
	let after;
	for (let i = 0; i < 35; i++) {
		after = await operation(deliveryId);
		if (after?.resentAs && (await operation(after.resentAs))?.state === "done") break;
		await delay(1_000);
	}
	assert.equal((await operation(after.resentAs))?.state, "done");
	await page.goto(app.baseUrl + route(box, failureId));
	const original = page.locator(`[data-conversation-message-id="${failureId}"]`);
	await original.waitFor();
	const expand = original.locator(':scope > div > button[aria-expanded="false"]');
	if (await expand.isVisible()) await expand.click();
	await original.getByRole("button", { name: /Collapse message from/ }).waitFor();
	await fix.waitFor({ state: "hidden" });
	await shot("no-banner-after-correction");
}

try {
	assert.ok(account, "No active owner or member for this mailbox");
	const cookie = await sessionCookie(app.baseUrl, account);
	const failures = [];
	for (const { width, height } of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
		if (process.env.CLIMB_UI_WIDTH && width !== Number(process.env.CLIMB_UI_WIDTH)) continue;
		const { page, context } = await ctx.page({ ...app, cookie }, { width, height, ...(width === 390 ? { isMobile: true, hasTouch: true } : {}) });
		page.setDefaultTimeout(12_000);
		let calls = 0;
		const shot = (name) => page.screenshot({path: join(shots, `${brand}-${width}-${name}.png`)});
		try {
			await page.route("**/ai/draft", async (request) => {
				calls++;
				const call = calls;
				if (call === 4 || call === 5) return;
				await new Promise((resolve) => setTimeout(resolve, 600));
				const paragraphs = call === 1 ? [first.greeting, first.body] : [first.greeting, ...Array(16).fill(first.body), note];
				await request.fulfill({ json: call === 3 ? { state: "unsupported", message: "Couldn’t write this one. Try again." } : {
					state: "ready", text: paragraphs.join("\n\n"),
					parts: { greeting: paragraphs[0], body: [{ kind: "text", text: paragraphs.slice(1).join("\n\n") }] },
					notes: [],
				} });
			});
			await page.goto(app.baseUrl + route(box, id));
			await page.getByRole("button", { name: "Reply", exact: true }).last().click();
			const editor = page.locator('[contenteditable="true"][aria-label="Message body"]');
			const signature = editor.locator("[data-mail-signature]");
			await editor.waitFor();
			await signature.waitFor();
			if (!(await editor.locator(":scope > p").allTextContents()).some((line) => line.trim())) {
				await editor.focus();
				await page.keyboard.insertText("Body before logo");
				await editor.locator(":scope > p").filter({ hasText: /^Body before logo$/ }).waitFor();
				assert.doesNotMatch(await signature.innerText(), /Body before logo/);
				await shot("body-before-logo");
			}
			await draftButton(page).click();
			await until(page, editor, first.body);
			await draftButton(page).waitFor();
			assert.equal(await editor.evaluate((node) => node === document.activeElement), false);
			if (brand === "wiser") assert.match(await signature.innerText(), /فريق WiserChat/);
			await shot("draft-arrived-without-focus");

			// A browser selection replaces the last authored line. This must preserve spaces and keep the footer separate.
			const signOff = await signature.innerText();
			await editor.focus();
			await page.keyboard.insertText("!");
			const authored = editor.getByText(first.body + "!", { exact: true });
			await authored.waitFor();
			assert.equal(await signature.innerText(), signOff);
			await authored.evaluate((line) => {
				line.closest("[contenteditable]").focus();
				const range = document.createRange();
				range.selectNodeContents(line);
				const selection = window.getSelection();
				selection.removeAllRanges();
				selection.addRange(range);
				document.dispatchEvent(new Event("selectionchange"));
			});
			await page.keyboard.type("Zeyad El-Shehally");
			await editor.locator(":scope > p").filter({ hasText: /^Zeyad El-Shehally$/ }).waitFor();
			assert.equal(await signature.innerText(), signOff);
			await shot("selection-and-sign-off");

			await draftButton(page).click();
			await until(page, editor, note);
			await signature.scrollIntoViewIfNeeded();
			assert.equal(await signature.evaluate((node) => {
				const rect = node.getBoundingClientRect();
				const foot = node.closest("form").querySelector("button[type=submit]").getBoundingClientRect();
				return rect.bottom <= foot.top && rect.top >= 0;
			}), true, "regenerated sign-off must be reachable above Send");
			await shot("regenerated-sign-off");

			await draftButton(page).click();
			await page.getByText("Couldn’t write this one. Try again.", { exact: true }).waitFor();
			await until(page, editor, note);
			await shot("draft-rejected");

			await draftButton(page).click();
			await page.getByRole("button", { name: "Cancel", exact: true }).click();
			await draftButton(page).waitFor();
			await until(page, editor, note);
			await page.clock.install();
			await draftButton(page).click();
			await page.getByRole("button", { name: "Cancel", exact: true }).waitFor();
			await shot("cancel-while-writing");
			await page.clock.fastForward(30_000);
			await page.getByText("Couldn’t write this one. Try again.", { exact: true }).waitFor();
			await draftButton(page).waitFor();
			await until(page, editor, note);
			await page.clock.resume();
			console.log(`${brand} ${width}×${height}: drafting, selection spacing, sign-off scroll, rejected draft, cancellation and deadline passed`);
			await page.getByRole("button", { name: "Discard", exact: true }).click();
			await page.getByRole("button", { name: /Discard (?:draft|changes)$/i }).click();
			await editor.waitFor({ state: "detached" });
			if (brand === "wiser") {
				await proveArrival(page, shot, width);
				console.log(`${brand} ${width}×${height}: arrival went straight to Suspicious`);
			} else {
				await proveCorrection(page, shot, cookie, width);
				console.log(`${brand} ${width}×${height}: the accepted correction cleared the old failure`);
			}
		} catch (error) {
			await shot("failure").catch(() => undefined);
			failures.push(error);
			console.error(`${brand} ${width}×${height}`, error);
		} finally {
			await context.close();
		}
	}
	if (failures.length) throw new AggregateError(failures, "Screen checks did not all pass");
} finally {
	await ctx.close();
	await app.stop();
}
