#!/usr/bin/env node
// After a deploy, wake every mailbox once so its migrations run here and not on someone's first open.
//   WARM_PASSWORD=… node scripts/warm-mailboxes.mjs --base https://<portal origin> --email <administrator>
// Signs in as the administrator, lists the mailboxes it manages, and asks the portal to wake each one
// (POST /api/v1/admin/mailboxes/:address/warm), four at a time, one retry each. Reads no mail.
import { buildLoginRequest, fetchWithTimeout } from "./recover-inbound-helpers.mjs";

const args = {};
for (let index = 2; index < process.argv.length; index += 2) args[process.argv[index].replace(/^--/, "")] = process.argv[index + 1];
const password = process.env.WARM_PASSWORD;
if (!args.base || !args.email || !password) {
	console.error("usage: WARM_PASSWORD=… node scripts/warm-mailboxes.mjs --base <origin> --email <administrator>");
	process.exit(1);
}
const baseUrl = new URL(args.base);
if (baseUrl.protocol !== "https:" && !["127.0.0.1", "localhost"].includes(baseUrl.hostname)) {
	console.error("--base must be https (or a local runtime on 127.0.0.1)");
	process.exit(1);
}

const login = buildLoginRequest(baseUrl, args.email, password);
const signedIn = await fetchWithTimeout(fetch, login.url, login.options, 15_000);
const cookie = signedIn.headers.getSetCookie().map((line) => line.split(";")[0]).join("; ");
if (!cookie || signedIn.status >= 400) throw new Error(`Sign-in failed with HTTP ${signedIn.status}`);
const headers = { cookie, origin: baseUrl.origin };

const listed = await fetchWithTimeout(fetch, `${baseUrl.origin}/api/v1/admin/mailboxes`, { headers }, 30_000);
if (!listed.ok) throw new Error(`Listing mailboxes failed with HTTP ${listed.status}`);
const addresses = (await listed.json()).mailboxes.filter((mailbox) => mailbox.isActive).map((mailbox) => mailbox.address);
console.log(`Waking ${addresses.length} mailboxes on ${baseUrl.origin}`);

async function warm(address) {
	for (let attempt = 1; ; attempt += 1) {
		const response = await fetchWithTimeout(fetch, `${baseUrl.origin}/api/v1/admin/mailboxes/${encodeURIComponent(address)}/warm`, { method: "POST", headers }, 120_000)
			.catch((error) => ({ ok: false, status: error.name }));
		if (response.ok) return `${(await response.json()).ms} ms`;
		if (attempt === 2) return `FAILED ${response.status}`;
	}
}

const queue = [...addresses];
const failed = [];
await Promise.all(Array.from({ length: 4 }, async () => {
	for (let address = queue.shift(); address; address = queue.shift()) {
		const result = await warm(address);
		if (result.startsWith("FAILED")) failed.push(address);
		console.log(`${address}  ${result}`);
	}
}));
console.log(failed.length ? `${failed.length} mailboxes did not wake: ${failed.join(", ")}` : "Every mailbox is awake.");
process.exitCode = failed.length ? 1 : 0;
