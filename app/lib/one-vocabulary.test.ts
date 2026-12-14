/**
 * S3 invariant nets: one vocabulary, one way to get anywhere.
 * 1. Every route round-trips: state → URL → state, and every old form redirects once to a canonical URL.
 * 2. Every concept on screen is in the concept list: every navigation label is built from it, and no retired word is drawn.
 * 3. Every command-bar entry is a G1 command, a navigation to a canonical URL, or a named surface.
 * 4. The shortcut guide equals the key map: each key it lists runs its command, and no key runs a command it omits.
 * Each net runs against today's code and against mutations of it, which it must reject.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { LIST_LABELS } from "../../shared/lists.ts";
import { transition, type ConversationState } from "../../shared/conversation-state.ts";
import { commandBarEntries, type BarContext, type BarEntry } from "./command-bar.ts";
import { actionOfCommand, commandById, COMMANDS, keyLabel, shortcutGuide } from "./commands.ts";
import { CONCEPTS, RETIRED, SECTIONS, STATUSES, VERBS } from "./concepts.ts";
import { ACTIONS, actionsFor, commandOf, type Where } from "./conversation-actions.ts";
import { resolveMailShortcut } from "./mail-keyboard.ts";
import { canonicalPath, LIST_NAMES, LISTS, pathOf, SETTINGS_TABS, TEAM_TABS, viewOf, type MailView } from "./mail-path.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));

// ── 1. Routes ────────────────────────────────────────────────────────────────

const MAILBOXES = ["hello@example.invalid", "sara.o'neil+team@example.invalid", "مبيعات@example.invalid"];
const IDS = ["c1", "<abc@mail.example>", "id/with spaces?&#", "رسالة-١"];
const QUERIES = ["", "invoice", 'from:a@b.invalid "القاهرة الجديدة"', "50% & more?"];

function* states(): Generator<MailView> {
	for (const view of [...LISTS, "search"] as const) for (const mailbox of [null, ...MAILBOXES]) for (const open of [null, ...MAILBOXES.flatMap((box) => IDS.map((id) => ({ mailbox: box, id })))]) {
		for (const query of view === "search" ? QUERIES : [""]) yield { view, mailbox, open, query };
	}
	for (const tab of SETTINGS_TABS) for (const mailbox of [null, ...MAILBOXES]) yield { view: "settings", tab, mailbox };
	for (const tab of TEAM_TABS) yield { view: "team", tab };
}

/** Each old form this app linked, and the state it must land on. */
const OLD: [string, MailView][] = [
	["/", { view: "inbox", mailbox: null, open: null, query: "" }],
	["/inbox/hello%40example.invalid", { view: "inbox", mailbox: "hello@example.invalid", open: null, query: "" }],
	["/inbox/hello%40example.invalid/inbox/c1", { view: "inbox", mailbox: null, open: { mailbox: "hello@example.invalid", id: "c1" }, query: "" }],
	["/done/hello%40example.invalid/archive/c1?mailbox=hello%40example.invalid", { view: "done", mailbox: "hello@example.invalid", open: { mailbox: "hello@example.invalid", id: "c1" }, query: "" }],
	["/sent/hello%40example.invalid/outbox/e1", { view: "sent", mailbox: null, open: { mailbox: "hello@example.invalid", id: "e1" }, query: "" }],
	["/inbox/hello%40example.invalid/draft/d1", { view: "drafts", mailbox: null, open: { mailbox: "hello@example.invalid", id: "d1" }, query: "" }],
	["/search/hello%40example.invalid/inbox/c1?q=pdf", { view: "search", mailbox: null, open: { mailbox: "hello@example.invalid", id: "c1" }, query: "pdf" }],
	["/mailbox/hello%40example.invalid", { view: "inbox", mailbox: "hello@example.invalid", open: null, query: "" }],
	["/mailbox/hello%40example.invalid/spam", { view: "junk", mailbox: "hello@example.invalid", open: null, query: "" }],
	["/mailbox/hello%40example.invalid/snoozed", { view: "later", mailbox: "hello@example.invalid", open: null, query: "" }],
	["/mailbox/hello%40example.invalid/archive/c1", { view: "done", mailbox: null, open: { mailbox: "hello@example.invalid", id: "c1" }, query: "" }],
	["/mailbox/hello%40example.invalid/emails/outbox", { view: "sent", mailbox: "hello@example.invalid", open: null, query: "" }],
	["/mailbox/hello%40example.invalid/settings", { view: "settings", tab: "you", mailbox: "hello@example.invalid" }],
	["/mailbox/hello%40example.invalid/automations", { view: "settings", tab: "rules", mailbox: "hello@example.invalid" }],
	["/archive", { view: "done", mailbox: null, open: null, query: "" }],
	["/spam?mailbox=hello%40example.invalid", { view: "junk", mailbox: "hello@example.invalid", open: null, query: "" }],
	["/inbox?mailbox=", { view: "inbox", mailbox: null, open: null, query: "" }],
	["/settings", { view: "settings", tab: "you", mailbox: null }],
	["/settings/appearance", { view: "settings", tab: "you", mailbox: null }],
	["/team", { view: "team", tab: "people" }],
	["/team/company", { view: "team", tab: "company-notes" }],
	["/team/ai-usage", { view: "team", tab: "health" }],
	["/today", { view: "inbox", mailbox: null, open: null, query: "" }],
];

/** The URL scheme holds if every state round-trips and every old form lands on its state in one redirect. */
function routeFailures(path: (state: MailView) => string, parse: typeof viewOf, redirect: typeof canonicalPath): string[] {
	const failures: string[] = [];
	for (const state of states()) {
		const url = new URL(path(state), "https://mail.invalid");
		const back = parse(url.pathname, url.search);
		if (JSON.stringify(back) !== JSON.stringify(state)) failures.push(`${JSON.stringify(state)} → ${url.pathname}${url.search} → ${JSON.stringify(back)}`);
		if (redirect(url.pathname, url.search) !== null) failures.push(`${url.pathname}${url.search} is canonical but redirects`);
	}
	for (const [old, want] of OLD) {
		const at = new URL(old, "https://mail.invalid");
		const to = redirect(at.pathname, at.search);
		if (!to) { failures.push(`${old} does not redirect`); continue; }
		const landed = new URL(to, "https://mail.invalid");
		if (redirect(landed.pathname, landed.search) !== null) failures.push(`${old} → ${to} needs a second redirect`);
		if (JSON.stringify(parse(landed.pathname, landed.search)) !== JSON.stringify(want)) failures.push(`${old} → ${to}, not ${path(want)}`);
	}
	return failures;
}

test("every route round-trips: state → URL → state, and every old form redirects once", () => {
	assert.deepEqual(routeFailures(pathOf, viewOf, canonicalPath), []);
});

test("the route net rejects a URL that loses state, an alias, and a redirect chain", () => {
	// The mailbox scope dropped from the URL.
	assert.notDeepEqual(routeFailures((state) => pathOf("mailbox" in state && state.view !== "team" ? { ...state, mailbox: null } as MailView : state), viewOf, canonicalPath), []);
	// The query dropped from a search.
	assert.notDeepEqual(routeFailures((state) => pathOf("query" in state ? { ...state, query: "" } : state), viewOf, canonicalPath), []);
	// An alias kept alive: /archive served as Done instead of redirecting.
	assert.notDeepEqual(routeFailures(pathOf, (pathname, search) => viewOf(pathname.replace(/^\/archive/, "/done"), search), (pathname, search) => pathname.startsWith("/archive") ? null : canonicalPath(pathname, search)), []);
	// An old form that lands on another old form.
	assert.notDeepEqual(routeFailures(pathOf, viewOf, (pathname, search) => pathname === "/mailbox/hello%40example.invalid/spam" ? "/spam?mailbox=hello%40example.invalid" : canonicalPath(pathname, search)), []);
});

// ── 2. Concepts on screen ────────────────────────────────────────────────────

const lower = (text: string) => text.toLowerCase();
const NAMES = new Set([...CONCEPTS, ...SECTIONS].map(lower));
const WORDED = new Set([...VERBS, ...STATUSES, "Next conversation", "Previous conversation", "Open conversation", "Close", "Search or run a command", "Keyboard shortcuts"].map(lower));

/** A label fits when it is a name, a verb or status, or one of the bar's phrasings around a name (an address, a time). */
function fits(label: string): boolean {
	const text = label.replace(/…$/, "").trim();
	if (NAMES.has(lower(text)) || WORDED.has(lower(text)) || NAMES.has(lower(text).replace(/s$/, ""))) return true;
	const around = /^(?:Go to|Settings:|Team:) (.+)$/.exec(text);
	if (around) return NAMES.has(lower(around[1]));
	if (/^Show (?:all your mailboxes|\S+@\S+)$/.test(text)) return true;
	if (/^Later: .+$/.test(text)) return true;
	return /^Search mail for “.+”$/.test(text);
}

/** The JSX text and quoted strings a screen can draw, from every component and route. */
function drawnText(): { file: string; text: string }[] {
	const files: string[] = [];
	const walk = (dir: string) => {
		for (const name of readdirSync(dir)) {
			const path = join(dir, name);
			if (statSync(path).isDirectory()) walk(path);
			else if (path.endsWith(".tsx") && !path.endsWith(".test.tsx")) files.push(path);
		}
	};
	walk(join(root, "app"));
	return files.flatMap((file) => {
		const source = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "").replace(/\{\/\*[\s\S]*?\*\/\}/g, "");
		const strings = [...source.matchAll(/"([^"\n]*)"|`([^`\n]*)`|>([^<>{}\n]+)</g)].map((match) => match[1] ?? match[2] ?? match[3] ?? "");
		return strings.map((text) => ({ file: file.slice(root.length), text }));
	});
}

/** Every navigation label the app draws, by where it is drawn. */
function navigationLabels(): { where: string; label: string }[] {
	const source = (file: string) => readFileSync(join(root, file), "utf8");
	const titles = ["app/routes/all-inboxes.tsx", "app/routes/later.tsx", "app/routes/junk.tsx", "app/routes/search-results.tsx", "app/routes/settings.tsx", "app/routes/team.tsx"]
		.flatMap((file) => [...source(file).matchAll(/<Mail(?:List)?Page title="([^"]+)"/g)].map((match) => ({ where: `${file} title`, label: match[1] })));
	const tabs = [
		...[...(/TAB_NAMES[^=]*= \{([^}]+)\}/.exec(source("app/routes/settings.tsx"))?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((match) => match[1]),
		...["app/routes/team.tsx", "app/routes/search-results.tsx"].flatMap((file) => [...(/const tabs = \[(.+)\];/.exec(source(file))?.[1] ?? "").matchAll(/label: "([^"]+)"/g)].map((match) => match[1])),
	].map((label) => ({ where: "tab", label }));
	assert.ok(tabs.length >= 8, "the tab labels were found");
	const sidebar = [...source("app/components/Sidebar.tsx").matchAll(/name="([^"]+)"/g)].map((match) => ({ where: "sidebar", label: match[1] }));
	const sections = [...source("app/routes/all-inboxes.tsx").matchAll(/<Section title="([^"]+)"/g)].map((match) => ({ where: "inbox section", label: match[1] }));
	const lists = Object.values(LIST_NAMES).map((label) => ({ where: "list", label }));
	const listLabels = Object.entries(LIST_LABELS).filter(([list]) => list !== "sending").map(([, label]) => ({ where: "list engine", label }));
	const guide = shortcutGuide().flatMap((section) => [{ where: "guide group", label: section.group }, ...section.items.map((item) => ({ where: "guide", label: item.label }))]);
	const actions = Object.values(ACTIONS).map(({ label }) => ({ where: "action", label }));
	const bar = allBarEntries().filter((entry) => !entry.id.startsWith("later-")).map((entry) => ({ where: "command bar", label: entry.label }));
	return [...titles, ...tabs, ...sidebar, ...sections, ...lists, ...listLabels, ...guide.filter(({ where }) => where === "guide"), ...actions, ...bar];
}

const GUIDE_GROUPS = new Set(["Move Through Mail", "Act on Mail", "Write", "Go To"]);

test("every concept on screen is in the concept list, and no retired word is drawn", () => {
	const off = navigationLabels().filter(({ label }) => !fits(label));
	assert.deepEqual(off, []);
	for (const section of shortcutGuide()) assert.ok(GUIDE_GROUPS.has(section.group), section.group);
	// A bare lower-case word is an id in code ("outbox" folder, "archived" state), not words on screen.
	const retired = drawnText().filter(({ text }) => !/^[a-z_-]+$/.test(text) && RETIRED.some((word) => new RegExp(`\\b${word}`, "i").test(text)));
	assert.deepEqual(retired, []);
	assert.deepEqual(drawnText().filter(({ text }) => /\(no subject\)/i.test(text)), [], "a missing subject is NO_SUBJECT, one spelling");
	// The concept list written for the record matches the one the code reads, when it is on this machine.
	const record = join(homedir(), "climb/mail/scratch/foundations/s3/concepts.md");
	try {
		const listed = [...readFileSync(record, "utf8").split("## Section names")[0]!.matchAll(/^- \*\*([^*]+)\*\*/gm)].map((match) => match[1]);
		assert.deepEqual([...listed].sort(), [...CONCEPTS].sort());
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
});

test("the concept net rejects a label outside the list and a retired word", () => {
	assert.equal(fits("More"), false);
	assert.equal(fits("Go to Archive"), false);
	assert.equal(fits("Shared Mailboxes"), false);
	assert.equal(fits("Go to Done"), true);
	assert.ok(RETIRED.some((word) => new RegExp(`\\b${word}`, "i").test("Held back as spam")));
});

// ── 3. Command bar ───────────────────────────────────────────────────────────

const PRESETS = [{ label: "Tomorrow", at: new Date("2026-12-14T06:00:00Z"), when: "Mon 8:00 AM" }];

function allBarEntries(): BarEntry[] {
	const contexts: BarContext[] = [];
	for (const target of [false, true]) for (const conversationOpen of [false, true]) for (const admin of [false, true]) for (const list of [...LISTS, null]) for (const scope of [null, MAILBOXES[0]!]) {
		contexts.push({ target, conversationOpen, admin, list, scope, mailboxes: MAILBOXES.map((id) => ({ id, email: id })), laterPresets: PRESETS });
	}
	return contexts.flatMap(commandBarEntries);
}

const SURFACES = new Set(["compose", "reply", "reply-all", "forward", "show-shortcuts"]);
const SAMPLE: ConversationState = { place: "inbox", owed: "us", read: false, laterUntil: null };

/** Why an entry is not a G1 command, a canonical navigation or a named surface, or null when it is one. */
function barFailure(entry: BarEntry): string | null {
	if ("navigate" in entry.run) {
		const url = new URL(entry.run.navigate, "https://mail.invalid");
		return viewOf(url.pathname, url.search) && canonicalPath(url.pathname, url.search) === null ? null : `${entry.id} goes to ${entry.run.navigate}`;
	}
	if ("later" in entry.run) return Number.isNaN(entry.run.later.getTime()) ? `${entry.id} has no time` : g1Failure(commandOf("later", entry.run.later), entry.id);
	const command = commandById(entry.run.command);
	if (!command) return `${entry.id} runs ${entry.run.command}, which is not in the map`;
	const action = actionOfCommand(command.id);
	if (action) return g1Failure(commandOf(action === "later" ? "later" : action, new Date("2026-12-14T06:00:00Z")), entry.id);
	return SURFACES.has(command.id) ? null : `${entry.id} is neither a G1 command, a navigation nor a named surface`;
}

/** A G1 command moves a conversation that is elsewhere (or marks it read): apply() has a transition for it. */
const g1Failure = (command: ReturnType<typeof commandOf>, id: string) => {
	if (command.kind === "read") return typeof command.read === "boolean" ? null : `${id} reads nothing`;
	const from: ConversationState = { ...SAMPLE, place: command.kind === "place" && command.place === "inbox" ? "done" : "inbox" };
	return transition(from, command) ? null : `${id} is not a G1 transition`;
};

test("every command-bar entry maps to a G1 command, a navigation or a named surface", () => {
	const entries = allBarEntries();
	assert.deepEqual(entries.map(barFailure).filter(Boolean), []);
	// Every conversation action of the map is offered somewhere, and on a list only where that list's set allows it.
	const acts = COMMANDS.filter((command) => "act" in command.does).map((command) => command.id);
	for (const id of acts) assert.ok(entries.some((entry) => "command" in entry.run && entry.run.command === id), id);
	for (const list of LISTS) {
		const where: Where = list === "drafts" ? "draft" : list;
		const offered = commandBarEntries({ target: true, conversationOpen: true, admin: false, list, scope: null, mailboxes: [], laterPresets: PRESETS })
			.flatMap((entry) => "command" in entry.run ? [actionOfCommand(entry.run.command)] : []).filter(Boolean);
		for (const action of offered) assert.ok(actionsFor(where).includes(action!) || (action === "read" && actionsFor(where).includes("unread")), `${list} offers ${action}`);
	}
	// Every list is one entry away.
	for (const list of LISTS) assert.ok(entries.some((entry) => "navigate" in entry.run && entry.run.navigate.startsWith(`/${list}`)), list);
});

test("the command-bar net rejects an entry that is neither a command nor a canonical navigation", () => {
	assert.ok(barFailure({ id: "x", label: "Go to Archive", run: { navigate: "/archive" } }));
	assert.ok(barFailure({ id: "x", label: "Refresh", run: { command: "refresh" as never } }));
	assert.ok(barFailure({ id: "x", label: "Next", run: { command: "next-message" } }));
	assert.equal(barFailure({ id: "x", label: "Done", run: { command: "done" } }), null);
});

// ── 4. Shortcut guide = key map ──────────────────────────────────────────────

const KEYS = [..."abcdefghijklmnopqrstuvwxyz0123456789#?/!@$%^&*-=[];',.", "Enter", "Escape"];
const press = (key: string, prefix?: "g") => resolveMailShortcut({ key, isTextEntry: false, isComposing: false, altKey: false, ctrlKey: false, metaKey: false, ...(prefix ? { pendingPrefix: prefix } : {}) });

/** What the keyboard really does, as "keys label → command". */
function keyboardMap(resolve: typeof press): Map<string, string> {
	const map = new Map<string, string>();
	for (const key of KEYS) {
		const first = resolve(key);
		if (first.command) map.set(keyLabel([key]), first.command);
		if (first.nextPrefix === "g") for (const second of KEYS) {
			const then = resolve(second, "g");
			if (then.command) map.set(keyLabel([key, second]), then.command);
		}
	}
	return map;
}

const guideMap = (guide: ReturnType<typeof shortcutGuide>) => new Map(guide.flatMap((section) => section.items.map((item) => [item.keys, item.id] as const)));

test("the shortcut guide equals the key map", () => {
	assert.deepEqual([...guideMap(shortcutGuide())].sort(), [...keyboardMap(press)].sort());
});

test("the shortcut net rejects a key missing from the guide and a guide entry no key runs", () => {
	const extraKey: typeof press = (key, prefix) => !prefix && key === "x" ? { command: "trash" } : press(key, prefix);
	assert.notDeepEqual([...guideMap(shortcutGuide())].sort(), [...keyboardMap(extraKey)].sort());
	const lostKey: typeof press = (key, prefix) => prefix === "g" && key === "t" ? {} : press(key, prefix);
	assert.notDeepEqual([...guideMap(shortcutGuide())].sort(), [...keyboardMap(lostKey)].sort());
});
