import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { repo } from "../lib/runtime.mjs";

// Routers mounted under a prefix (workers/app.ts, workers/routes/admin.ts); every other router is mounted at "/".
const PREFIX = { mailboxRoutes: "/api/v1/mailboxes/:mailboxId/ai", adminApp: "/admin", adminQuizApp: "/admin/quizzes", quizApp: "/quizzes", adminInboundRecoveryApp: "/admin" };
// Route modules that register on their own `app` and are mounted under a prefix (workers/index.ts).
const FILE_PREFIX = { "workers/routes/shared-mailbox-admin.ts": "/api/v1/admin", "workers/routes/admin-outbound-recovery.ts": "/admin" };
// Callers that are not the UI by nature: the SES webhook, OAuth and MCP for outside clients, the agent socket and the PWA manifest.
const NOT_UI = [/^\/webhooks\//, /^\/authorize/, /^\/oauth/, /^\/mcp/, /^\/\.well-known/, /^\/agents\//, /^\/manifest\.webmanifest$/, /^\*$/];
// Worker-rendered pages are UI too: their links, forms and inline scripts are callers.
const WORKER_PAGES = ["routes/admin", "routes/auth-pages", "routes/brand", "routes/credential-recovery", "quiz/admin-routes", "quiz/rep-routes", "quiz/render", "oauth/consent"].map((name) => `workers/${name}.ts`);

const sources = (dir, pattern) => readdirSync(join(repo, dir), { recursive: true })
	.filter((path) => pattern.test(path) && !/\.test\.tsx?$/.test(path) && !path.startsWith("testing/"))
	.map((path) => join(dir, path));
const read = (path) => readFileSync(join(repo, path), "utf8");

function mountedRoutes() {
	const routes = new Set();
	for (const file of sources("workers", /\.ts$/)) {
		for (const [, receiver, method, path] of read(file).matchAll(/\b(\w+)\.(get|post|put|delete|patch|all)\(\s*"(\/[^"]*)"/g)) {
			if (receiver === "manifestEntries") continue;
			const prefix = PREFIX[receiver] ?? FILE_PREFIX[file] ?? "";
			const full = `${prefix}${path === "/" && prefix ? "" : path}`;
			if (!NOT_UI.some((pattern) => pattern.test(full))) routes.add(`${method.toUpperCase()} ${full}`);
		}
	}
	return [...routes].sort();
}

const piece = (segment) => (segment.startsWith(":") || segment === "*" ? "(\\$\\{[^}]+\\}|[\"']\\s*\\+[^+;]+?(\\+\\s*[\"']|(?=[,;)]))|[^/\"'`?\\s]+)" : segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
const END = "(?=[\"'`?#]|\\$\\{|$)";

/**
 * A caller writes the path with ${...} (or "+...+") for each :param: whole; from
 * a base variable, as the tail after it; relative to the mailbox, as the suffix
 * after a param; or as the collection path it then appends an id to. Past the
 * path, a non-GET route needs its method named in the same file.
 */
function callsRoute(route, text) {
	const [method, path] = route.split(" ");
	const segments = path.split("/").slice(1);
	const shapes = [new RegExp(`["'\`]/${segments.map(piece).join("/")}${END}`, "m")];
	for (let start = 1; start < segments.length; start++) {
		const rest = segments.slice(start);
		const tail = rest.map(piece).join("/");
		if (rest.filter((segment) => !segment.startsWith(":")).length >= 2 || (rest.length > 1 && !rest[0].startsWith(":"))) shapes.push(new RegExp(`\\}/${tail}${END}`, "m"));
		else if (!segments[start - 1].startsWith(":") && rest.some((segment) => !segment.startsWith(":"))) shapes.push(new RegExp(`/${piece(segments[start - 1])}["'\`][\\s\\S]*\\}/${tail}${END}`, "m"));
		if (segments[start - 1].startsWith(":") && !rest[0].startsWith(":")) shapes.push(new RegExp(`["'\`]${tail}${END}`, "m"));
		if (!rest[0].startsWith(":")) shapes.push(new RegExp(`\\+\\s*["']/${tail}(?=["',;)]|$)`, "m"));
	}
	let collection = segments.length;
	while (collection > 0 && segments[collection - 1].startsWith(":")) collection--;
	if (collection < segments.length && collection > 1) shapes.push(new RegExp(`["'\`]/${segments.slice(0, collection).map(piece).join("/")}(?=["'\`?#/]|\\$\\{|$)`, "m"));
	if (!shapes.some((shape) => shape.test(text))) return false;
	return method === "GET" || method === "ALL" || new RegExp(`\\b${method}\\b|\\.${method.toLowerCase()}\\b|method=["']?${method.toLowerCase()}`, "i").test(text);
}

function settingsKeys() {
	const block = /export interface MailboxSettings \{\n([\s\S]*?)\n\}/.exec(read("app/types/index.ts"))[1];
	return [...block.matchAll(/^\t(\w+)\??:/gm)].map((match) => match[1]);
}

export default {
	title: "No orphans",
	threshold: "every mounted route has a UI caller; every stored mailbox setting is read somewhere",
	async run() {
		const client = [...sources("app", /\.tsx?$/), ...sources("shared", /\.ts$/), "public/sw.js", ...WORKER_PAGES].map(read);
		const orphans = mountedRoutes().filter((route) => !client.some((text) => callsRoute(route, text)));
		const code = [...sources("app", /\.tsx?$/), ...sources("workers", /\.ts$/)].map(read).join("\n");
		const unread = settingsKeys().filter((key) => !new RegExp(`(\\?\\.|\\.)${key}\\b|\\["${key}"\\]|\\{[^}]*\\b${key}\\b[^}]*\\}\\s*=\\s*[\\w.?]*settings`).test(code));
		const total = orphans.length + unread.length;
		return {
			status: total === 0 ? "pass" : "fail",
			value: total,
			detail: `${orphans.length} route(s) with no UI caller: ${orphans.join(", ") || "none"}. ${unread.length} stored setting(s) never read: ${unread.join(", ") || "none"}.`,
		};
	},
};
