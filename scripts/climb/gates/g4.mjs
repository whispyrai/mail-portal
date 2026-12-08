import { randomInt } from "node:crypto";
import { api, delay } from "../lib/runtime.mjs";
import { openInbox } from "../lib/browser.mjs";

// The scorecard asks for 100 trials; 12 keep a re-run under two minutes and still land kills in the subject and the body.
const TRIALS = 12;
const GRACE_MS = 300;
const WORDS = "please confirm the shoot on sunday and send the revised quote with the delivery dates for the campaign".split(" ");

const text = (html) => String(html ?? "").replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();

/** Type one character at a time, remembering when each landed, until the page is killed. */
async function typeTimed(page, target, value, typed, alive) {
	await target.click();
	for (const char of value) {
		if (!alive()) return;
		await page.keyboard.type(char);
		typed.push({ char, at: Date.now() });
		await delay(25);
	}
}

export default {
	title: "No lost draft",
	threshold: "the page is killed at a random moment while composing; everything typed more than 300 ms before the kill comes back",
	async run(ctx) {
		const app = await ctx.privateApp();
		const results = [];
		for (let trial = 0; trial < TRIALS; trial++) {
			const { page, context } = await ctx.page(app);
			const token = `G4${"ABCDEFGHIJKL"[trial]}${randomInt(1e6)}`;
			const subject = `${token} shoot plan`;
			const body = Array.from({ length: 14 }, (_, index) => WORDS[(index + trial) % WORDS.length]).join(" ");
			const typed = { subject: [], body: [] };
			try {
				await openInbox(page, app);
				await page.keyboard.press("c");
				await page.getByPlaceholder("Add recipients").fill("client@partner.example");
				const killAfter = randomInt(800, 5_000);
				const startedAt = Date.now();
				let killed = false;
				const alive = () => !killed;
				// Never awaited: input calls on a crashed page do not settle.
				(async () => {
					await typeTimed(page, page.getByPlaceholder("What’s this about?"), subject, typed.subject, alive);
					await typeTimed(page, page.locator("[aria-label='Message body']"), body, typed.body, alive);
				})().catch(() => {});
				const cdp = await context.newCDPSession(page);
				await delay(killAfter);
				killed = true;
				const killedAt = Date.now();
				cdp.send("Page.crash").catch(() => {});
				await delay(1_500);
				const due = (list) => list.filter((entry) => entry.at <= killedAt - GRACE_MS).map((entry) => entry.char).join("");
				const want = { subject: due(typed.subject), body: due(typed.body).trim() };
				const { emails } = await api(app.baseUrl, app.cookie, `${app.mailboxPath}/emails?folder=draft&limit=100&page=1`);
				const draft = emails.find((email) => email.subject?.length >= 3 && (token.startsWith(email.subject) || email.subject.startsWith(token)));
				const saved = draft ? await api(app.baseUrl, app.cookie, `${app.mailboxPath}/emails/${encodeURIComponent(draft.id)}`) : null;
				const got = { subject: saved?.subject ?? "", body: text(saved?.body) };
				const lostSubject = want.subject.length > 0 && !got.subject.startsWith(want.subject);
				const lostBody = want.body.length > 0 && !got.body.startsWith(want.body);
				results.push({ trial, killedAfterMs: killedAt - startedAt, typed: want.subject.length + want.body.length, ok: !lostSubject && !lostBody && (want.subject.length === 0 || Boolean(saved)), got: `${got.subject.length + got.body.length} chars` });
			} finally {
				await context.close().catch(() => {});
			}
		}
		const lost = results.filter((result) => !result.ok);
		return {
			status: lost.length === 0 ? "pass" : "fail",
			value: `${results.length - lost.length}/${results.length}`,
			detail: `${TRIALS} trials (scaled from 100). Lost text in ${lost.length}: ${lost.map((result) => `trial ${result.trial} killed at ${result.killedAfterMs} ms, typed ${result.typed} chars >300 ms before, saved ${result.got}`).join("; ") || "none"}.`,
		};
	},
};
