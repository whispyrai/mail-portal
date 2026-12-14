#!/usr/bin/env node
// Rolls a release back in the mailboxes: each one goes back to the point just before the release's migrations ran
// (Durable Object point-in-time recovery, workers/durableObject/migrate-mailbox.ts) and is held there. Everything a mailbox
// stored after that point goes with it, mail that arrived since included.
//   RESTORE_PASSWORD=… node scripts/restore-mailboxes.mjs --base https://<portal origin> --email <administrator> --mailbox <address>|--all
// Run it while the release is still deployed (the route is the release's), then deploy the Worker that ran before.
// A held mailbox never migrates under this release again; once a fixed release is ready, --release lets it.
import { buildLoginRequest, fetchWithTimeout } from "./recover-inbound-helpers.mjs";

const args = {};
for (let index = 2; index < process.argv.length; index += 1) {
	const name = process.argv[index].replace(/^--/, "");
	args[name] = ["all", "release"].includes(name) ? true : process.argv[++index];
}
const password = process.env.RESTORE_PASSWORD;
if (!args.base || !args.email || !password || !args.mailbox === !args.all) {
	console.error("usage: RESTORE_PASSWORD=… node scripts/restore-mailboxes.mjs --base <origin> --email <administrator> (--mailbox <address> | --all) [--release]");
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

let addresses = [args.mailbox];
if (args.all) {
	const listed = await fetchWithTimeout(fetch, `${baseUrl.origin}/api/v1/admin/mailboxes`, { headers }, 30_000);
	if (!listed.ok) throw new Error(`Listing mailboxes failed with HTTP ${listed.status}`);
	addresses = (await listed.json()).mailboxes.map((mailbox) => mailbox.address);
}
console.log(`${args.release ? "Releasing" : "Restoring"} ${addresses.length} mailboxes on ${baseUrl.origin}`);

const failed = [];
for (const address of addresses) {
	const response = await fetchWithTimeout(fetch, `${baseUrl.origin}/api/v1/admin/mailboxes/${encodeURIComponent(address)}/restore`, { method: args.release ? "DELETE" : "POST", headers }, 120_000)
		.catch((error) => ({ ok: false, status: error.name, json: async () => ({}) }));
	const answer = await response.json().catch(() => ({}));
	if (!response.ok || answer.status === "failed") failed.push(address);
	// The undo bookmark puts the mailbox back to just before this restore, should the restore itself be the mistake.
	console.log(`${address}  ${!response.ok ? `FAILED HTTP ${response.status}`
		: args.release ? "released"
		: answer.status === "restored" ? `restored to ${answer.at} (undo bookmark ${answer.undo})`
		: answer.status === "new" ? "created by this release: nothing earlier to go back to"
		: `FAILED ${answer.error}`}`);
}
console.log(failed.length ? `${failed.length} mailboxes failed: ${failed.join(", ")}` : `Every mailbox is ${args.release ? "released" : "restored"}.`);
process.exitCode = failed.length ? 1 : 0;
