// One process per brand keeps Wrangler's build, binding ids and copy of storage separate.
import { existsSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { ensureBuild, fakeOutbound, repo, sessionCookie, startApp } from "./runtime.mjs";
import { snapshotState } from "./state.mjs";
import { collectMessages, prepareAccess, readManifest, sampleMessages, sourceReader, verifyAccess } from "./render-corpus.mjs";
import { IMAGE_PASSES, browserSession, engines, measureMessage, stubImage } from "./render-viewer.mjs";
import { collectResults } from "./render-results.mjs";

const { brand, count, snapshots, shots, port, parallel, output, consoleOnly } = JSON.parse(process.argv[2]);
const started = performance.now();
const result = collectResults(shots);
let app;
let browserEngines = [];
let completed = 0;
const details = { brand, completed, coldOpenRetries: 0, phases: {} };
const MESSAGE_DEADLINE_MS = 120_000;
const log = (line) => console.error(`G3R ${brand} ${line}`);
function checkpoint(final = false) {
	const tmp = `${output}.tmp`;
	writeFileSync(tmp, JSON.stringify({ ...details, ...result.summary(), completed, final, ms: Math.round(performance.now() - started) }));
	renameSync(tmp, output);
}
try {
	details.build = await ensureBuild(log);
	const restored = performance.now();
	const manifest = readManifest(snapshots, brand);
	const state = await snapshotState(snapshots, brand);
	const { selected, regranted } = prepareAccess(state.dir, manifest, state.account.email);
	details.regranted = regranted;
	const outbound = fakeOutbound();
	app = await startApp({ stateDir: state.dir, port, snapshotJwtSecret: manifest.runtime.secrets.JWT_SECRET,
		outbound: {
			async service(request) {
				if (request.method === "GET" && request.headers.get("accept")?.startsWith("image/")) {
					const body = await stubImage(request.url);
					return body ? new Response(body, { headers: { "content-type": "image/png" } }) : new Response(null, { status: 404 });
				}
				return outbound.service(request);
			},
		} });
	app.viewerRoute = existsSync(join(repo, "app/routes/all-inboxes.tsx")) ? "global-inbox" : "message-deep-link";
	details.viewerRoute = app.viewerRoute;
	const rows = await collectMessages(app, state.dir, manifest, selected);
	details.total = rows.length;
	const picked = sampleMessages(rows, count);
	details.selected = picked.length;
	const testUsers = new Map();
	const boxes = new Set();
	for (const row of picked) {
		if (boxes.has(row.mailbox)) continue;
		boxes.add(row.mailbox);
		if (!testUsers.has(row.account.email)) testUsers.set(row.account.email, sessionCookie(app.baseUrl, row.account));
		await verifyAccess(app, row, await testUsers.get(row.account.email));
	}
	details.phases.restoreAndPreflightMs = Math.round(performance.now() - restored);
	browserEngines = await engines();
	details.engines = Object.fromEntries(browserEngines.map((engine) => [engine.name, engine.reason ?? "measured"]));
	const readSource = sourceReader(app);
	// Content classes run wide; timing classes run in their own pass at two workers, so they measure the app, not the box.
	const passes = [{ name: "content", workers: parallel, timing: false }, ...(consoleOnly ? [] : [{ name: "timing", workers: 2, timing: true }])];
	for (const pass of passes) for (const engine of browserEngines.filter((entry) => entry.browser)) {
		const begin = performance.now();
		const before = completed;
		let next = 0;
		const session = browserSession(app, engine.browser, engine.viewports[0]);
		// Prefer sharing sessions in each mailbox, but select independently of this order.
		const ordered = picked.sort((a, b) => a.mailbox.localeCompare(b.mailbox) || a.id.localeCompare(b.id));
		await Promise.all(Array.from({ length: Math.min(pass.workers, picked.length) }, async () => {
			let worker = await session();
			try {
				while (next < ordered.length) {
					const row = ordered[next++];
					const reference = { brand, id: row.id, mailbox: row.mailbox };
					const seen = new Set();
					try {
						const source = await readSource(row);
						const record = async (datum, page, target) => {
							const variant = `${pass.name}:${engine.name}/${datum.width}/${datum.theme}/${datum.requestedImages}`;
							await result.record(reference, variant, datum, page, target);
							seen.add(variant);
						};
						// A page that never settles is recorded as unmeasured; closing its context ends every wait on it.
						const hung = setTimeout(() => worker.context.close().catch(() => {}), MESSAGE_DEADLINE_MS);
						try {
							await measureMessage(worker, row, engine, source, record, { consoleOnly, timing: pass.timing });
						} catch (error) {
							// Some old routes consume the query param before the pane
							// updates on warm navigation. Try a fresh document once.
							if (seen.size || worker.page.isClosed()) throw error;
							details.coldOpenRetries++;
							await measureMessage(worker, row, engine, source, record, { cold: true, consoleOnly, timing: pass.timing });
						} finally {
							clearTimeout(hung);
						}
					} catch (error) {
						const reason = String(error.message).split("\n")[0].slice(0, 200);
						for (const { width } of engine.viewports) for (const theme of ["light", "dark"]) for (const images of IMAGE_PASSES) {
							const variant = `${pass.name}:${engine.name}/${width}/${theme}/${images}`;
							if (!seen.has(variant)) await result.record(reference, variant, { findings: { unmeasured: 1 }, reason }, worker.page);
						}
						if (worker.page.isClosed()) {
							log(`${engine.name} ${row.mailbox}/${row.id} did not settle in ${MESSAGE_DEADLINE_MS / 1000}s`);
							worker = await session();
						}
					}
					completed++;
					if (completed % 100 === 0) {
						log(`${pass.name} ${engine.name} ${completed} message passes complete`);
						checkpoint();
					}
				}
			} finally {
				await worker.context.close();
			}
		}));
		details.phases[`${pass.name}:${engine.name}Ms`] = Math.round(performance.now() - begin);
		if (pass.name === "content") (details.completedPerEngine ??= {})[engine.name] = completed - before;
	}
} catch (error) {
	details.error = error.message.split("\n")[0].slice(0, 220);
	log(details.error);
} finally {
	await Promise.all(browserEngines.map((engine) => engine.browser?.close()));
	await app?.stop();
	checkpoint(true);
}
