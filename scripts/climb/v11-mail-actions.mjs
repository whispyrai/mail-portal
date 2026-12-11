// Local real-v3 checks for the admin and mailbox workflows. Use CLIMB_BRAND=whispyr.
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
const [box, priceId] = Object.entries(manifest.keys["rep-price"].emailIds)[0];
const admin = manifest.accounts.find(({ role, active }) => role === "admin" && active);
const seller = manifest.accounts.find(({ email }) => email === box);
const width = Number(process.env.CLIMB_UI_WIDTH ?? 1440);
const height = width === 390 ? 844 : 900;
const aiPort = Number(process.env.CLIMB_UI_AI_PORT ?? 18364);
const port = Number(process.env.CLIMB_GATES_PORT ?? 5464);
const shots = join(out, "screens");
const runDir = join(out, `live-ai-${width}`);
mkdirSync(shots, { recursive: true, mode: 0o700 });
mkdirSync(runDir, { recursive: true, mode: 0o700 });
const ctx = createContext({ evidence: shots, log: console.error });
await ensureBuild(console.error);
const state = await snapshotState(snapshots, "whispyr");
const { startAiStandIn, readAiEnv } = await import(pathToFileURL(join(homedir(), "Documents/hesham-os/wiserchat/initiatives/team-mail-portal/climb/tool/lib/ai-standin.mjs")));
const ai = startAiStandIn({ host: "127.0.0.1", port: aiPort, aiEnv: readAiEnv(join(homedir(), "climb/mail/ai.env")), runDir });
await once(ai, "listening");
const app = await startApp({ stateDir: state.dir, port, aiProxy: `http://127.0.0.1:${aiPort}`, snapshotJwtSecret: manifest.runtime.secrets.JWT_SECRET });
const open = (cookie) => ctx.page({ ...app, cookie }, { width, height, ...(width === 390 ? { isMobile: true, hasTouch: true } : {}) });
const shot = (page, name) => page.screenshot({path: join(shots, `whispyr-${width}-${name}.png`)});
const mailboxRoute = `/mailbox/${encodeURIComponent(box)}`;
const note = "First replies offer a demo and do not give a per-seat price.";
const companyEndpoint = "/api/v1/admin/ai/company";

async function draftForPrice(page) {
	await page.goto(app.baseUrl + `${mailboxRoute}/open/${priceId}`);
	await page.getByRole("button", { name: "Reply", exact: true }).last().click();
	const editor = page.locator('[contenteditable="true"][aria-label="Message body"]');
	await editor.waitFor();
	const response = page.waitForResponse((response) =>
		response.request().method() === "POST" && new URL(response.url()).pathname.endsWith("/ai/draft"), { timeout: 31_000 });
	const start = Date.now();
	await page.getByRole("button", { name: "Draft with AI", exact: true }).click();
	const result = await (await response).json();
	assert.equal(result.state, "ready", result.message ?? result.error);
	await page.getByRole("button", { name: "Cancel", exact: true }).waitFor({ state: "hidden", timeout: 31_000 });
	assert.ok(Date.now() - start <= 31_000);
	return editor.locator(":scope > p").allTextContents().then((lines) => lines.join("\n"));
}

async function proveRuleUndo(page) {
	const from = "sender@local-proof.example";
	const subject = `Inbox rule check ${width}`;
	await deliver(app.baseUrl, { from, to: box, raw: eml({
		from, to: box, subject, messageId: `rule-proof-${width}@local-proof.example`, date: Date.now(),
		text: "Could you send me the project notes?",
	}) });
	await page.goto(app.baseUrl + mailboxRoute + "/inbox");
	const checkbox = page.getByRole("checkbox", { name: new RegExp(subject) });
	await checkbox.check({ timeout: 15_000 });
	if (width === 390) await page.getByRole("button", { name: "More bulk actions" }).click();
	await page.getByRole("button", { name: "Make a rule from this…" }).click();
	const name = `Local archive proof ${width}`;
	await page.getByLabel("Rule name").fill(name);
	const enabled = page.waitForResponse((response) =>
		response.request().method() === "POST" && new URL(response.url()).pathname.endsWith("/enable"));
	await page.getByRole("button", { name: "Enable rule", exact: true }).click();
	assert.ok((await enabled).ok());
	const rule = page.locator("li").filter({ has: page.getByRole("heading", { name, exact: true }) });
	await page.waitForURL((url) => decodeURIComponent(url.pathname) === `/mailbox/${box}/inbox`);
	await checkbox.check({ timeout: 15_000 });
	await page.locator("button").filter({ hasText: /^\s*Archive\s*$/ }).filter({ visible: true }).click();
	await page.getByText(/^Archived: 1 conversation/).waitFor();
	await page.getByRole("button", { name: "Undo", exact: true }).click();
	await checkbox.waitFor();
	await shot(page, "archive-undone");
	await page.goto(app.baseUrl + `/settings/rules?mailbox=${encodeURIComponent(box)}`);
	await rule.getByRole("button", { name: "Disable", exact: true }).waitFor();
	await shot(page, "rule-still-enabled");
}

const failures = [];
async function check(name, run) {
	try { await run(); console.log(`${name} passed at ${width}×${height}`); }
	catch (error) { failures.push(error); console.error(name, error); }
}
try {
	const adminCookie = await sessionCookie(app.baseUrl, admin);
	const sellerCookie = await sessionCookie(app.baseUrl, seller);
	await check("Writing voice from sent mail", async () => {
		const { page, context } = await open(sellerCookie);
		try {
			await page.goto(app.baseUrl + `/settings/writing?mailbox=${encodeURIComponent(box)}`);
			await page.getByRole("heading", { name: "Writing Voice", exact: true }).waitFor();
			await page.getByRole("button", { name: /^(Edit voice|Set writing voice)$/ }).waitFor({ timeout: 45_000 });
			await shot(page, "writing-voice");
			await page.getByText("Drafts learn your voice from sent mail.", { exact: true }).waitFor({ timeout: 45_000 });
		} finally { await context.close(); }
	});
	const defaults = (await api(app.baseUrl, adminCookie, companyEndpoint)).notes;
	await check("Default notes give prices when asked", async () => {
		const baseline = await open(sellerCookie);
		try {
			const answered = await draftForPrice(baseline.page);
			await shot(baseline.page, "default-price-draft");
			assert.match(answered, /80\s*EGP|EGP\s*80|80\s*جنيه/i);
		} finally { await baseline.context.close(); }
	});
	await check("Saved company policy wins", async () => {
		const administrator = await open(adminCookie);
		try {
			await administrator.page.goto(app.baseUrl + "/team/company?edit=1");
			await administrator.page.getByLabel("What to offer in a first reply").fill(note);
			await administrator.page.getByRole("button", { name: "Done", exact: true }).click();
			await administrator.page.getByText(note, { exact: true }).waitFor();
			assert.deepEqual((await api(app.baseUrl, adminCookie, companyEndpoint)).notes, { ...defaults, rulesForFirstReplies: note });
			await shot(administrator.page, "admin-company-notes");
		} finally { await administrator.context.close(); }
		const overridden = await open(sellerCookie);
		try {
			// A persisted reply may be restored with text, so deliberately request a replacement.
			const answered = await draftForPrice(overridden.page);
			await shot(overridden.page, "demo-first-draft");
			assert.match(answered, /demo|walk[- ]?through|ديمو/i);
			assert.doesNotMatch(answered, /\d\s*(?:EGP|AED|جنيه)|(?:EGP|AED|جنيه)\s*\d/i);
		} finally { await overridden.context.close(); }
	});
	await check("Archive Undo and active rule", async () => {
		const { page, context } = await open(sellerCookie);
		try { await proveRuleUndo(page); }
		catch (error) { await shot(page, "rule-proof-failure").catch(() => undefined); throw error; }
		finally { await context.close(); }
	});
	if (failures.length) throw new AggregateError(failures, "Mail actions did not all pass");
} finally {
	await ctx.close();
	await app.stop();
	await new Promise((resolve) => ai.close(resolve));
}
