// The layout contract, measured: nothing a person can press moves once it is on screen, unless they moved it.
// Each flow lets late content land (a Brief, a draft, a teammate's presence, pictures, toasts, a selection bar) and
// records where every interaction target is, frame by frame, from the moment it appears. A target that moves more
// than 1 px while it stays on screen fails the flow. Used by the S1 net and by G24.
import { inboxPath } from "./browser.mjs";

export const LIMIT_PX = 1;

const BRIEF = {
	state: "ready",
	brief: {
		// Short on purpose: a Brief shorter than its room is the one that would pull the thread up as it lands.
		about: { text: "They want the revised quote before Sunday.", citations: [] },
		context: [],
		owedByUs: null,
		owedByThem: null,
		next: null,
		commitments: { us: [], them: [] },
	},
};
const DRAFT_TEXT = "Hi,\n\nThanks for the note. Sunday works for us, and I will send the revised quote today with the 2-bedroom options near 90th Street.\n\nBest,";
const draftParts = (text) => ({ greeting: "", body: [{ kind: "text", text }], signOff: "" });
const DRAFT = { state: "ready", body: DRAFT_TEXT.split("\n\n").map((line) => `<p>${line}</p>`).join(""), text: DRAFT_TEXT, parts: draftParts(DRAFT_TEXT), ownerBlanks: [], notes: [] };

/** Installed in the page: follows every interaction target inside `scope` from the frame it first shows. */
function tracker() {
	const TARGETS = "button, a[href], input:not([type=hidden]), textarea, select, iframe, [role=button], [role=menuitem], [role=menuitemradio], [role=option], [role=checkbox], [role=switch], [role=tab], [contenteditable=true], [data-row-open]";
	// Inside a message being written, what follows the words (its signature, a picture in it) flows with them, as it
	// does when the writer types: the editor itself must hold, its contents may not.
	const SKIP = "[data-toast-slot], [aria-hidden=true], .animate-pulse, [contenteditable=true] *";
	const label = (element) => (element.getAttribute("aria-label") || element.innerText || element.getAttribute("title") || element.tagName).trim().replace(/\s+/g, " ").slice(0, 48);
	const onScreen = (rect) => rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.right > 0 && rect.top < innerHeight && rect.left < innerWidth;
	// What the pointer would land on: the target itself, not something covering it.
	const hittable = (element, rect) => {
		const x = Math.min(Math.max(rect.left + rect.width / 2, 0), innerWidth - 1);
		const y = Math.min(Math.max(rect.top + rect.height / 2, 0), innerHeight - 1);
		const hit = document.elementFromPoint(x, y);
		return Boolean(hit) && (hit === element || element.contains(hit) || Boolean(hit.closest?.("label")?.contains(element)));
	};
	let run = null;
	window.__layoutTrack = {
		start(scope) {
			run?.stop();
			const seen = new Map();
			const moves = [];
			const startedAt = performance.now();
			let frame = 0;
			const sample = () => {
				const roots = scope ? [...document.querySelectorAll(scope)] : [document.body];
				const present = new Set();
				for (const root of roots) {
					for (const element of root.querySelectorAll(TARGETS)) {
						if (element.closest(SKIP)) continue;
						const rect = element.getBoundingClientRect();
						const shown = onScreen(rect) && element.checkVisibility({ visibilityProperty: true, opacityProperty: true });
						if (!shown) continue;
						present.add(element);
						const known = seen.get(element);
						if (!known) {
							if (hittable(element, rect)) seen.set(element, { first: rect, label: label(element), worst: 0 });
							continue;
						}
						// A label that grows keeps its start edge; whichever edge held, held.
						const across = Math.min(Math.abs(rect.left - known.first.left), Math.abs(rect.right - known.first.right));
						const move = Math.max(Math.abs(rect.top - known.first.top), across);
						if (move > known.worst) {
							known.worst = move;
							if (move > 1) moves.push({ label: known.label, px: Math.round(move), at: Math.round(performance.now() - startedAt), dy: Math.round(rect.top - known.first.top) });
						}
					}
				}
				// Gone from screen (closed, scrolled off by the person, unmounted): followed afresh if it comes back.
				for (const element of seen.keys()) if (!present.has(element)) seen.delete(element);
				frame = requestAnimationFrame(sample);
			};
			sample();
			run = { stop: () => cancelAnimationFrame(frame), moves, seen };
		},
		stop() {
			run?.stop();
			const moves = run?.moves ?? [];
			const followed = run?.seen.size ?? 0;
			run = null;
			const worst = new Map();
			for (const move of moves) if (!worst.has(move.label) || worst.get(move.label).px < move.px) worst.set(move.label, move);
			return { followed, moves: [...worst.values()].sort((a, b) => b.px - a.px) };
		},
	};
}

const wait = (ms) => new Promise((done) => setTimeout(done, ms));

async function follow(page, scope) {
	await page.evaluate(tracker);
	await page.evaluate((selector) => window.__layoutTrack.start(selector), scope ?? null);
}
const stop = (page) => page.evaluate(() => window.__layoutTrack.stop());
const verdict = ({ followed, moves }, extra = "") => ({
	ok: followed > 0 && moves.length === 0 && !extra,
	why: followed === 0 ? "no targets were followed" : moves.length
		? `${moves.length} moved: ${moves.slice(0, 4).map((move) => `"${move.label}" ${move.px}px${move.dy ? ` (${move.dy > 0 ? "down" : "up"} ${Math.abs(move.dy)})` : " across"} at ${move.at}ms`).join(", ")}${extra ? `; ${extra}` : ""}`
		: extra || `${followed} targets held`,
});

/** The Brief takes its time; whether one is coming is known at once (`?cached=1`). */
async function slowBrief(page, ms) {
	await page.route("**/conversations/*/brief**", async (route) => {
		const url = new URL(route.request().url());
		if (route.request().method() === "GET" && url.searchParams.get("cached") === "1") {
			// Whether a Brief will show answers after the thread does: the pane must wait for it, not guess.
			await wait(Math.min(ms, 700));
			return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ state: "writing" }) }).catch(() => {});
		}
		await wait(ms);
		await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(BRIEF) }).catch(() => {});
	});
}

/** A teammate opens the conversation and starts replying: the feed says so on its next answer. */
async function teammateArrives(page, conversation) {
	await page.route("**/api/v1/changes", async (route) => {
		const response = await route.fetch();
		const body = await response.json().catch(() => null);
		const id = conversation();
		if (body?.mailboxes && id) {
			for (const slice of Object.values(body.mailboxes)) {
				slice.presence = [...(slice.presence ?? []), { userId: "usr_teammate", email: "ibrahem@wiserchat.ai", conversationId: id, state: "replying" }];
			}
		}
		await route.fulfill({ response, body: JSON.stringify(body) });
	});
}

/** A draft that streams into the composer over three seconds. */
/**
 * The AI a reply meets: the reply the server prepared lands `preparedMs` after Reply (none when null), and Draft with
 * AI streams its words in. The gates' build has no model, so both are answered here.
 */
async function replyAi(page, preparedMs) {
	await page.route("**/prepared-reply**", async (route) => {
		if (preparedMs !== null) await wait(preparedMs);
		await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(preparedMs === null ? null : DRAFT) }).catch(() => {});
	});
	await page.route("**/ai/draft", async (route) => {
		const words = DRAFT_TEXT.split(" ");
		const lines = [];
		for (let index = 4; index < words.length; index += 4) lines.push(JSON.stringify({ state: "writing", text: words.slice(0, index).join(" "), parts: draftParts(words.slice(0, index).join(" ")) }));
		lines.push(JSON.stringify(DRAFT));
		// Playwright fulfils a body at once; the stream's pace is the wait before it.
		await wait(1_200);
		await route.fulfill({ status: 200, contentType: "application/x-ndjson; charset=UTF-8", body: `${lines.join("\n")}\n` }).catch(() => {});
	});
}

/** The reply a flow began is thrown away, so the next flow (and the other engine) finds the conversation as it was. */
async function discardReply(page) {
	const discard = page.locator("[data-compose-surface] [aria-label='Discard']").first();
	if (!await discard.isVisible().catch(() => false)) return;
	await discard.click();
	const confirm = page.getByRole("button", { name: /^Discard (draft|changes)$/ });
	if (await confirm.first().isVisible({ timeout: 3_000 }).catch(() => false)) await confirm.first().click();
	await page.locator("[aria-label='Message body']").waitFor({ state: "hidden", timeout: 10_000 }).catch(() => {});
}

/**
 * A conversation of more than one message in a shared mailbox (where teammates show), else any with a reply; with
 * `sole`, a conversation of one message (where a reply's autosaved draft must not turn it into a thread).
 */
async function openThread(page, app, { shared = "contact@wiserchat.ai", sole = false } = {}) {
	await page.goto(`${app.baseUrl}/inbox${shared ? `?${new URLSearchParams({ mailbox: shared })}` : ""}`);
	await page.locator("[data-email-id]").first().waitFor({ timeout: 30_000 });
	await wait(2_000);
	// One we answered, so its header already carries a time when a teammate's presence arrives beside it.
	const answered = page.locator("[data-email-id]:has([aria-label$=' messages'])", { hasText: /replied/ });
	const rows = page.locator("[data-email-id]:has([aria-label$=' messages'])");
	const lone = page.locator("[data-email-id]:not(:has([aria-label$=' messages']))");
	const row = sole && (await lone.count()) ? lone.first() : (await answered.count()) ? answered.first() : (await rows.count()) ? rows.first() : page.locator("[data-email-id]").first();
	const id = await row.getAttribute("data-email-id");
	return { row, id };
}

async function conversationOf(page, app, mailbox, emailId) {
	const response = await page.request.get(`${app.baseUrl}/api/v1/mailboxes/${encodeURIComponent(mailbox)}/emails/${encodeURIComponent(emailId)}`);
	const email = await response.json().catch(() => ({}));
	return email.conversation_id ?? email.thread_id ?? emailId;
}

const PANE = "section[aria-label='Conversation']";

export const FLOWS = [
	{
		name: "open a conversation while its Brief, a teammate and pictures arrive",
		async run(page, app) {
			let conversation = null;
			await slowBrief(page, 2_500);
			await teammateArrives(page, () => conversation);
			const { row, id } = await openThread(page, app);
			conversation = await conversationOf(page, app, "contact@wiserchat.ai", id);
			await follow(page, PANE);
			await row.locator("[data-row-open]").click();
			await wait(7_000);
			return verdict(await stop(page));
		},
	},
	{
		name: "a menu stays put while the Brief lands under it",
		async run(page, app) {
			await slowBrief(page, 3_000);
			const { row } = await openThread(page, app);
			await row.locator("[data-row-open]").click();
			const menu = page.locator(`${PANE} [aria-label='Message actions']`).first();
			await menu.waitFor({ timeout: 15_000 });
			await menu.click();
			// A menu on a desktop; on a phone the same choices come up as a sheet.
			const choices = "[role='menu'], [role='dialog']";
			await page.locator(choices).first().waitFor();
			await page.waitForFunction(() => document.getAnimations().every((animation) => animation.playState !== "running"));
			await follow(page, `${choices}, ${PANE}`);
			await wait(4_000);
			return verdict(await stop(page));
		},
	},
	...[false, true].map((sole) => ({
		name: sole ? "a reply to a lone message holds still while its draft streams in" : "a reply holds still while its draft streams in",
		async run(page, app) {
			// The prepared reply lands 2.5 s after Reply; then Draft with AI streams a new one over it.
			await replyAi(page, 2_500);
			await slowBrief(page, 0);
			const { row } = await openThread(page, app, { sole });
			await row.locator("[data-row-open]").click();
			await page.getByRole("button", { name: "Reply", exact: true }).first().click();
			await page.locator("[aria-label='Message body']").waitFor({ timeout: 15_000 });
			// The reply opening is the writer's own doing; what lands after it is followed.
			await wait(1_000);
			await follow(page, `${PANE}, [data-compose-surface]`);
			const body = page.locator("[aria-label='Message body']");
			await body.filter({ hasText: "Sunday works for us" }).waitFor({ timeout: 10_000 }).catch(() => {});
			await wait(800);
			await page.getByRole("button", { name: "Draft with AI", exact: true }).click();
			await wait(4_000);
			const text = await body.innerText().catch(() => "");
			const result = await stop(page);
			await discardReply(page);
			return verdict(result, text.includes("Sunday works for us") ? "" : `the draft never arrived (body "${text.replace(/\s+/g, " ").slice(0, 80)}")`);
		},
	})),
	{
		name: "toasts come and go over a reply being written",
		async run(page, app) {
			await replyAi(page, null);
			const { row } = await openThread(page, app);
			await row.locator("[data-row-open]").click();
			await page.getByRole("button", { name: "Reply", exact: true }).first().click();
			const body = page.locator("[aria-label='Message body']");
			await body.waitFor({ timeout: 15_000 });
			await body.click();
			await page.keyboard.type("Confirmed for Sunday.");
			await page.getByRole("button", { name: "Send", exact: true }).click();
			await body.waitFor({ state: "hidden" });
			await page.getByRole("button", { name: "Reply", exact: true }).first().click();
			await body.waitFor();
			await body.click();
			await page.keyboard.type("One more thing:");
			await wait(500);
			// The first reply's toast is still up; it leaves while the second is written. Nothing is pressed meanwhile.
			await follow(page, `${PANE}, [data-compose-surface]`);
			const toast = page.locator("[data-toast-slot] [data-toast-title]");
			const sawToast = await toast.count() > 0;
			await toast.first().waitFor({ state: "detached", timeout: 30_000 }).catch(() => {});
			await wait(800);
			const result = await stop(page);
			await discardReply(page);
			return verdict(result, sawToast ? "" : "no toast was on screen");
		},
	},
	{
		name: "the list holds still while it settles",
		async run(page, app) {
			await page.goto(`${app.baseUrl}/inbox`);
			await page.locator("[data-email-id]").first().waitFor({ timeout: 30_000 });
			await follow(page, "[data-mail-list-scroll]");
			await wait(6_000);
			return verdict(await stop(page));
		},
	},
	{
		name: "ticking a row moves no other row",
		async run(page, app) {
			await page.goto(`${app.baseUrl}${inboxPath(app)}`);
			await page.locator("[data-email-id]").first().waitFor({ timeout: 30_000 });
			await wait(3_000);
			await follow(page, "[data-mail-list-scroll]");
			await page.locator("[data-email-id] [role=checkbox]").nth(1).click();
			await wait(1_500);
			const result = await stop(page);
			await page.keyboard.press("Escape");
			return verdict(result);
		},
	},
	{
		name: "Back from a conversation returns to the open group, where it was",
		async run(page, app, { phone }) {
			await page.goto(`${app.baseUrl}/inbox`);
			await page.locator("[data-email-id]").first().waitFor({ timeout: 30_000 });
			await wait(2_000);
			const group = page.locator("section[aria-label='Everything Else'] [role=listitem] > div > button[aria-expanded]").first();
			if (!await group.count()) return { ok: false, why: "no sender line to open" };
			await group.scrollIntoViewIfNeeded();
			await group.click();
			const rows = page.locator("section[aria-label='Everything Else'] [role=list][aria-label^='Mail from'] [data-email-id]");
			await rows.first().waitFor({ timeout: 15_000 });
			const target = rows.first();
			// The group sits mid-list, the way someone working down the Inbox reaches it.
			await page.evaluate(() => {
				const list = document.querySelector("[data-mail-list-scroll]");
				const line = document.querySelector("section[aria-label='Everything Else'] [role=list][aria-label^='Mail from']");
				list.scrollTop += line.getBoundingClientRect().top - list.getBoundingClientRect().top - list.clientHeight / 3;
			});
			await wait(500);
			const before = await target.boundingBox();
			const top = await page.evaluate(() => document.querySelector("[data-mail-list-scroll]").scrollTop);
			await target.locator("[data-row-open]").click();
			await page.locator(PANE).waitFor({ timeout: 15_000 });
			await wait(1_500);
			if (phone) await page.locator(`${PANE} button[aria-label^='Back']`).first().click();
			else await page.goBack();
			await rows.first().waitFor({ timeout: 15_000 }).catch(() => {});
			await wait(1_000);
			const open = await group.getAttribute("aria-expanded").catch(() => null);
			const after = await target.boundingBox().catch(() => null);
			const topAfter = await page.evaluate(() => document.querySelector("[data-mail-list-scroll]")?.scrollTop ?? -1);
			const moved = before && after ? Math.max(Math.abs(after.y - before.y), Math.abs(after.x - before.x)) : Infinity;
			const ok = open === "true" && moved <= LIMIT_PX && Math.abs(topAfter - top) <= LIMIT_PX;
			return { ok, why: `group ${open === "true" ? "open" : "closed"}; row ${Number.isFinite(moved) ? `${Math.round(moved)}px from where it was` : "gone"}; list at ${Math.round(topAfter)} of ${Math.round(top)}` };
		},
	},
	{
		name: "phone rows keep the sender's name",
		phoneOnly: true,
		async run(page, app) {
			await page.goto(`${app.baseUrl}/inbox`);
			await page.locator("[data-email-id]").first().waitFor({ timeout: 30_000 });
			await wait(2_500);
			const rows = await page.evaluate(() => [...document.querySelectorAll("[data-email-id]")].slice(0, 30).flatMap((row) => {
				const name = row.querySelector("[data-row-name]");
				const line = name?.closest("[data-row-line]");
				if (!name || !line) return [{ id: row.getAttribute("data-email-id"), problem: "no name on the row" }];
				const shown = name.getBoundingClientRect().width;
				// A cut name is cut inside it (the person chip truncates its own text): the widest part is the whole name.
				const whole = Math.max(name.scrollWidth, ...[...name.querySelectorAll("*")].map((part) => part.scrollWidth));
				const room = line.getBoundingClientRect().width;
				// The name keeps its whole width, or at least half the line; marks give way before it does.
				const cut = shown + 1 < Math.min(whole, room / 2);
				const marks = [...line.querySelectorAll("[data-row-mark]")].filter((mark) => mark.getClientRects().length && mark.scrollWidth > mark.getBoundingClientRect().width + 1);
				const overflow = line.scrollWidth > line.clientWidth + 1;
				return cut || marks.length || overflow ? [{ id: row.getAttribute("data-email-id"), problem: `${cut ? `name ${Math.round(shown)}/${whole}px of ${Math.round(room)}` : ""}${marks.length ? " a mark is cut" : ""}${overflow ? " the line overflows" : ""}`.trim(), name: name.textContent }] : [];
			}));
			return { ok: rows.length === 0, why: rows.length ? rows.slice(0, 4).map((row) => `${row.name ?? row.id}: ${row.problem}`).join("; ") : "every name whole or at least half the line" };
		},
	},
];

export const VIEWPORTS = [
	{ name: "desktop", viewport: { width: 1440, height: 900 } },
	{ name: "phone", phone: true, viewport: { width: 390, height: 844 }, touch: true },
];

/**
 * Run every flow at both widths in each engine, a fresh browser context per run. `newContext(engine, options)` returns
 * a signed-in context on `app`.
 */
export async function runLayoutContract({ app, engines, newContext, log = () => {}, only }) {
	const outcomes = [];
	for (const engine of engines) {
		for (const width of VIEWPORTS) {
			for (const flow of FLOWS) {
				if (only && !only.test(flow.name)) continue;
				if (flow.phoneOnly && !width.phone) continue;
				const name = `${engine} ${width.name}: ${flow.name}`;
				// Mocked answers must reach the page: a service worker would fetch around them (WebKit does not route its requests).
				const context = await newContext(engine, { serviceWorkers: "block", viewport: width.viewport, hasTouch: Boolean(width.touch), ...(width.touch && engine === "chromium" ? { isMobile: true } : {}) });
				const page = await context.newPage();
				const errors = [];
				page.on("pageerror", (error) => errors.push(String(error.message ?? error).split("\n")[0]));
				try {
					const result = await flow.run(page, app, { phone: Boolean(width.phone), engine });
					outcomes.push({ name, ...result, why: `${result.why}${errors.length ? `; page errors: ${errors.slice(0, 2).join(" | ")}` : ""}` });
				} catch (error) {
					outcomes.push({ name, ok: false, why: `could not run: ${String(error.message ?? error).split("\n")[0]}` });
				} finally {
					await context.close();
				}
				log(`${outcomes.at(-1).ok ? "ok  " : "FAIL"} ${name}: ${outcomes.at(-1).why}`);
			}
		}
	}
	return outcomes;
}
