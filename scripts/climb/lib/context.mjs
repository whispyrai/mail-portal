import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { ensureBuild, portBase, sessionCookie, startApp, work } from "./runtime.mjs";
import { fixtureState, largeState, snapshotState } from "./state.mjs";

/** Lazily started shared resources; each gate asks only for what it measures. */
export function createContext({ evidence, snapshot, log }) {
	const started = [];
	const once = (factory) => {
		let promise;
		return () => (promise ??= factory());
	};
	const build = once(() => ensureBuild(log));
	let nextPort = portBase;

	async function launch(source, prepare) {
		await build();
		const state = source === "snapshot" ? await snapshotState(snapshot) : source === "large" ? await largeState(10_000, log) : await fixtureState(log);
		await prepare?.(state.dir);
		const app = await startApp({ stateDir: state.dir, port: nextPort++ });
		started.push(app);
		const cookie = await sessionCookie(app.baseUrl, state.account);
		return { ...app, ...state, cookie, mailboxPath: `/api/v1/mailboxes/${encodeURIComponent(state.mailbox)}` };
	}

	const browser = once(async () => {
		const { chromium } = await import("playwright");
		// Chromium keeps its shared memory in TMPDIR; a nearly full /tmp tmpfs crashes pages mid-run.
		const tmp = join(work, "browser-tmp");
		mkdirSync(tmp, { recursive: true });
		const instance = await chromium.launch({ headless: true, env: { ...process.env, TMPDIR: tmp } });
		started.push({ stop: () => instance.close() });
		return instance;
	});

	const ctx = {
		log,
		snapshot,
		build,
		evidence(...parts) {
			const dir = join(evidence, ...parts);
			mkdirSync(dir, { recursive: true });
			return dir;
		},
		/** The fixture mailbox, shared by gates that only read or that restore what they touch. */
		app: once(() => launch("fixture")),
		/** The seed snapshot when --state is given, else the fixture mailbox. */
		world: once(() => (snapshot ? launch("snapshot") : ctx.app())),
		/** The fixture mailbox with 10,000 messages of imported history. */
		largeApp: once(() => launch("large")),
		/** A private fixture app for gates that mutate a lot or inject faults into storage before start. */
		privateApp: (prepare) => launch("fixture", prepare),
		// A gate that starts its own server takes the next port, so it never lands on one a shared app holds.
		port: () => nextPort++,
		browser,
		async page(app, { width = 1440, height = 900, ...options } = {}) {
			const context = await (await browser()).newContext({ viewport: { width, height }, timezoneId: "Africa/Cairo", ...options });
			await context.addCookies(app.cookie.split("; ").map((pair) => {
				const [name, ...value] = pair.split("=");
				return { name, value: value.join("="), url: app.baseUrl };
			}));
			const page = await context.newPage();
			return { page, context };
		},
		async close() {
			for (const item of started.reverse()) await item.stop().catch(() => {});
		},
	};
	return ctx;
}
