import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { repo, run, work } from "../lib/runtime.mjs";

const ROWS = 50_000;
const RUNS = 40;
const LIMIT_MS = 50;

/** Bundle the probe entry together with the production MailboxDO. */
async function bundle() {
	const script = join(work, "sql-probe/probe.js");
	const result = await run(join(repo, "node_modules/.bin/esbuild"), [join(repo, "scripts/climb/lib/sql-probe-entry.ts"), "--bundle", "--format=esm", "--platform=neutral", "--main-fields=module,main", "--conditions=workerd,worker,browser", "--external:cloudflare:*", "--external:node:*", `--outfile=${script}`]);
	if (result.code !== 0) throw new Error(`probe bundle failed: ${result.output.slice(-1500)}`);
	return script;
}

// The hot reads a mail client makes on every screen: the folder list, its count, opening a thread, resolving a reply's thread, and search.
const inboxPage = (after = null, limit = 25) => [
	"probe@example.com", [{ kind: "rows", list: "inbox", after, limit }],
];

const QUERIES = [
	{ name: "Inbox page and count", method: "readLists", args: inboxPage() },
	{ name: "Inbox after 975 rows", method: "readLists", args: inboxPage({ at: "2026-09-25T12:00:00.000Z", ties: "after", conversationId: "t7000" }) },
	{ name: "first Inbox row and count", method: "readLists", args: inboxPage(null, 1) },
	{ name: "unread counts on the change feed", method: "feed", args: [null, { userId: "probe", email: "probe@example.com", conversationId: null, state: "viewing" }, null, true] },
	{ name: "folder badges", method: "getFolders", args: [] },
	{ name: "open thread", method: "getThreadEmails", args: ["t4000"] },
	{ name: "resolve thread from References", method: "resolveCanonicalThreadId", args: [["<m24001@probe.example>", "<m24000@probe.example>"]] },
	{ name: "search 'budget'", method: "searchEmails", args: [{ query: "budget", page: 1, limit: 25 }] },
	{ name: "count search 'budget'", method: "countSearchResults", args: [{ query: "budget" }] },
	{ name: "search from:sender12", method: "searchEmails", args: [{ from: "sender12@partner.example", page: 1, limit: 25 }] },
];

export default {
	title: "Hot SQL",
	threshold: `list, count, thread-resolve and search on a ${ROWS.toLocaleString("en")}-email mailbox each p95 <= ${LIMIT_MS} ms; EXPLAIN shows no SCAN emails`,
	async run(ctx) {
		const { Miniflare, Log, LogLevel } = await import("miniflare");
		const mf = new Miniflare({
			log: new Log(LogLevel.ERROR),
			modules: true,
			scriptPath: await bundle(),
			modulesRoot: join(work, "sql-probe"),
			compatibilityDate: "2026-03-12",
			compatibilityFlags: ["nodejs_compat"],
			durableObjects: { MAILBOX: { className: "ProbeMailboxDO", useSQLite: true } },
			r2Buckets: ["BUCKET"],
			d1Databases: ["DB"],
			kvNamespaces: ["OAUTH_KV"],
			bindings: { BRAND: "wiser", DOMAINS: "example.com", FEATURES: [], EMAIL_ADDRESSES: [] },
		});
		try {
			const call = async (body) => {
				const response = await mf.dispatchFetch("http://probe/", { method: "POST", body: JSON.stringify(body) });
				const text = await response.text();
				if (!response.ok) throw new Error(`${body.method ?? body.action}: ${text.slice(0, 400)}`);
				return JSON.parse(text);
			};
			await call({ action: "seed", count: ROWS });
			const rows = [];
			for (const query of QUERIES) {
				const statements = await call({ action: "probe", method: query.method, args: query.args });
				// A full scan of emails, under its own name or an alias (FROM emails e); scans of CTE results are not counted.
				const scans = [...new Set(statements.flatMap((statement) => {
					const names = new Set(["emails", ...[...statement.sql.matchAll(/\bemails\s+(?:AS\s+)?(\w+)/gi)].map((match) => match[1])]);
					return statement.plan.filter((line) => names.has(/^SCAN (\w+)/.exec(line)?.[1])).map((line) => `${line} (emails)`);
				}))];
				const times = [];
				for (let index = 0; index < RUNS; index++) {
					const started = performance.now();
					await call({ action: "call", method: query.method, args: query.args });
					times.push(performance.now() - started);
				}
				times.sort((a, b) => a - b);
				rows.push({ ...query, p95: times[Math.ceil(times.length * 0.95) - 1], scans, statements });
			}
			writeFileSync(join(ctx.evidence("g12"), "plans.json"), JSON.stringify(rows, null, "\t"));
			const failing = rows.filter((row) => row.p95 > LIMIT_MS || row.scans.length);
			return {
				status: failing.length === 0 ? "pass" : "fail",
				value: { failing: failing.length, worstP95Ms: Math.round(Math.max(...rows.map((row) => row.p95))) },
				detail: `${rows.map((row) => `${row.name}: p95 ${row.p95.toFixed(1)} ms${row.scans.length ? ` [${row.scans.join(", ")}]` : ""}`).join("; ")}. ${ROWS} rows; p95 over ${RUNS} calls timed from Node through workerd (includes a ~1 ms round trip). Plans per statement: evidence g12/plans.json.`,
			};
		} finally {
			await mf.dispose();
		}
	},
};
