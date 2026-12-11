// Local real-v3 proof for Compose › To many people: paste, first lines, review, send, live progress, Sent, a reply
// that threads. Use CLIMB_BRAND=whispyr; CLIMB_UI_WIDTH=1440|390 and CLIMB_UI_SCHEME=light|dark pick the screen.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createContext } from "./lib/context.mjs";
import { eml } from "./lib/mail.mjs";
import { readManifest } from "./lib/render-corpus.mjs";
import { api, deliver, ensureBuild, sessionCookie, startApp } from "./lib/runtime.mjs";
import { snapshotState } from "./lib/state.mjs";

const [snapshots, out] = process.argv.slice(2);
const manifest = readManifest(snapshots, "whispyr");
const [box] = Object.entries(manifest.keys["rep-price"].emailIds)[0];
const seller = manifest.accounts.find(({ email }) => email === box);
const width = Number(process.env.CLIMB_UI_WIDTH ?? 1440);
const height = width === 390 ? 844 : 900;
const scheme = process.env.CLIMB_UI_SCHEME === "dark" ? "dark" : "light";
const aiPort = Number(process.env.CLIMB_UI_AI_PORT ?? 5549);
const port = Number(process.env.CLIMB_GATES_PORT ?? 5441);
const shots = join(out, "screens");
const runDir = join(out, `live-ai-${width}-${scheme}`);
mkdirSync(shots, { recursive: true, mode: 0o700 });
mkdirSync(runDir, { recursive: true, mode: 0o700 });
const ctx = createContext({ evidence: shots, log: console.error });
await ensureBuild(console.error);
const state = await snapshotState(snapshots, "whispyr");
const { startAiStandIn, readAiEnv } = await import(pathToFileURL(join(homedir(), "Documents/hesham-os/wiserchat/initiatives/team-mail-portal/climb/tool/lib/ai-standin.mjs")));
const ai = startAiStandIn({ host: "127.0.0.1", port: aiPort, aiEnv: readAiEnv(join(homedir(), "climb/mail/ai.env")), runDir });
await once(ai, "listening");
const app = await startApp({ stateDir: state.dir, port, aiProxy: `http://127.0.0.1:${aiPort}`, snapshotJwtSecret: manifest.runtime.secrets.JWT_SECRET });
const shot = (page, name) => page.screenshot({ path: join(shots, `whispyr-${width}-${scheme}-${name}.png`) });
const mailboxApi = `/api/v1/mailboxes/${encodeURIComponent(box)}`;
const rows = (body) => Array.isArray(body) ? body : body.emails ?? body.items ?? body.rows ?? [];
const bare = (id) => String(id ?? "").replace(/^<|>$/g, "");

try {
	const cookie = await sessionCookie(app.baseUrl, seller);
	// People this mailbox has written with, so some first lines have real mail behind them.
	const inbox = rows(await api(app.baseUrl, cookie, `${mailboxApi}/emails?folder=inbox&limit=100`));
	const domain = box.split("@")[1];
	const known = [...new Set(inbox.map((email) => String(email.sender ?? "").toLowerCase()))]
		.filter((address) => address.includes("@") && !address.endsWith(`@${domain}`) && !/no-?reply|notification|mailer|bounce/.test(address))
		.slice(0, 6);
	const synthetic = Array.from({ length: 234 }, (_, index) => `lead-${index + 1}@partner-co.example`);
	const list = [...known, ...synthetic, "not-an-address", "sara@", synthetic[0]].join("\n");
	const expected = known.length + synthetic.length;

	const { page, context } = await ctx.page({ ...app, cookie }, {
		width, height, colorScheme: scheme, ...(width === 390 ? { isMobile: true, hasTouch: true } : {}),
	});
	try {
		await page.goto(app.baseUrl + `/mailbox/${encodeURIComponent(box)}/inbox`);
		await page.getByRole("button", { name: "Compose", exact: true }).filter({ visible: true }).first().click();
		await page.getByRole("button", { name: "To many people", exact: true }).click();
		await page.getByLabel("Recipients").fill(list);
		await page.getByRole("status").filter({ hasText: `${expected.toLocaleString()} people will get it` }).waitFor();
		await page.getByLabel("Subject").fill("Whispyr now books viewings for you");
		const editor = page.locator('[contenteditable="true"][aria-label="Message body"]');
		await editor.click();
		await page.keyboard.press("ControlOrMeta+Home");
		await page.keyboard.type("Hi,");
		await page.keyboard.press("Enter");
		await page.keyboard.press("Enter");
		await page.keyboard.type("Whispyr now books property viewings straight from WhatsApp, so a lead who asks for a visit gets a time without waiting for the team. Reply to this email and I will set it up for you this week.");
		await shot(page, "1-recipients");

		const lines = page.waitForResponse((response) => new URL(response.url()).pathname.endsWith("/bulk/first-lines"), { timeout: 60_000 });
		await page.getByRole("switch", { name: "Personal first line" }).click();
		assert.ok((await lines).ok(), "first lines answered");
		await page.getByText(/get a first line from your past mail|No first line came from your past mail/).waitFor({ timeout: 180_000 });
		await shot(page, "2-first-lines");

		await page.getByRole("button", { name: "Review and send", exact: true }).click();
		const dialog = page.getByRole("dialog");
		await dialog.getByRole("heading", { name: `Send to ${expected.toLocaleString()} People?` }).waitFor();
		await dialog.locator("iframe").first().waitFor();
		await page.waitForTimeout(800);
		await shot(page, "3-review");
		const firstLines = dialog.getByRole("region", { name: "First lines" });
		if (await firstLines.count()) {
			await firstLines.scrollIntoViewIfNeeded();
			await shot(page, "4-review-first-lines");
		}

		const created = page.waitForResponse((response) => response.request().method() === "POST" && /\/bulk$/.test(new URL(response.url()).pathname));
		await dialog.getByRole("button", { name: `Send to ${expected.toLocaleString()} people`, exact: true }).click();
		const { jobId } = await (await created).json();
		assert.ok(jobId, "the campaign was admitted");
		await page.getByText(new RegExp(`of ${expected.toLocaleString()} sent`)).first().waitFor({ timeout: 15_000 });
		await shot(page, "5-progress");
		await page.getByText(new RegExp(`^${expected.toLocaleString()} of ${expected.toLocaleString()} sent, done at`)).waitFor({ timeout: 120_000 });
		await shot(page, "6-done");

		const progress = await api(app.baseUrl, cookie, `${mailboxApi}/bulk/${encodeURIComponent(jobId)}`);
		assert.equal(progress.sent, expected);
		assert.equal(progress.failed, 0);
		const sends = app.outbound.sends.filter((send) => send.tags.DeliveryId);
		assert.equal(new Set(sends.map((send) => send.deliveryId)).size, sends.length, "no delivery reached SES twice");

		await page.goto(app.baseUrl + `/mailbox/${encodeURIComponent(box)}/sent`);
		await page.getByText(`Sent to ${expected.toLocaleString()} people`).first().waitFor({ timeout: 15_000 });
		await shot(page, "7-sent-row");

		// A reply to one copy lands in that copy's conversation, like any reply.
		const copy = progress.recipients.find((row) => row.email === synthetic[0]);
		const sent = await api(app.baseUrl, cookie, `${mailboxApi}/emails/${encodeURIComponent(copy.emailId)}`);
		const replyId = `bulk-reply-${width}-${scheme}@partner-co.example`;
		await deliver(app.baseUrl, { from: synthetic[0], to: box, raw: eml({
			from: synthetic[0], to: box, subject: `Re: ${sent.subject}`, messageId: replyId, date: Date.now(),
			inReplyTo: bare(sent.message_id), references: [bare(sent.message_id)], text: "Yes please, Thursday works.",
		}) });
		let reply;
		for (let tries = 0; tries < 30 && !reply; tries += 1) {
			reply = rows(await api(app.baseUrl, cookie, `${mailboxApi}/emails?folder=inbox&limit=50`)).find((email) => email.sender === synthetic[0]);
			if (!reply) await new Promise((resolve) => setTimeout(resolve, 500));
		}
		assert.ok(reply, "the reply arrived");
		const thread = (email) => email.conversation_id ?? email.thread_id ?? email.id;
		assert.equal(thread(reply), thread(sent), "the reply joined the sent copy's conversation");
		await page.goto(app.baseUrl + `/mailbox/${encodeURIComponent(box)}/inbox/${encodeURIComponent(thread(reply))}`);
		await page.getByText("Yes please, Thursday works.", { exact: true }).filter({ visible: true }).last().waitFor({ timeout: 15_000 });
		await shot(page, "8-reply-threads");
		console.log(`bulk compose passed at ${width}×${height} ${scheme}: ${expected} sent once each, reply threaded`);
	} catch (error) {
		await shot(page, "failure").catch(() => undefined);
		throw error;
	} finally {
		await context.close();
	}
} finally {
	await ctx.close();
	await app.stop();
	await new Promise((resolve) => ai.close(resolve));
}
