import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import { digestOf, domainTokens, idTokens, isPersonAddress } from "./real-snapshot-guard.mjs";

/** Generated and installed trees the repo ignores; every other file is read, committed or not, in a checkout or a copy. */
const SKIP = new Set(["node_modules", ".git", "build", "dist", ".wrangler", ".react-router", ".vite", ".agents", "script-logs", "graft"]);
function* filesUnder(dir) {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (SKIP.has(entry.name)) continue;
		const path = join(dir, entry.name);
		if (entry.isDirectory()) yield* filesUnder(path);
		else if (entry.isFile()) yield path;
	}
}

/**
 * No identifier of real mail (a message, conversation or attachment id, a Message-ID) is in the repo: tests, fixtures
 * and scripts use synthetic mail. The real ids are known here only by digest (real-snapshot-digests.mjs writes them).
 */
test("no file in the repo holds an identifier from the real mail snapshots", () => {
	const readDigests = (name) => new Set(readFileSync(new URL(name, import.meta.url), "utf8").trim().split("\n"));
	const real = readDigests("./real-snapshot-ids.txt");
	const domains = readDigests("./real-snapshot-domains.txt");
	assert.ok(real.size > 1000, "the digests of the real snapshots are present");
	assert.ok(domains.size > 1, "the digests of the customer domains are present");
	const root = join(import.meta.dirname, "../..");
	const found = [];
	for (const path of filesUnder(root)) {
		if (/real-snapshot-(?:ids|domains)\.txt$/u.test(path) || /\.(?:png|jpe?g|gif|webp|ico|pdf|zst|woff2?|ttf|lockb|tsbuildinfo|tgz)$/i.test(path)) continue;
		const text = readFileSync(path, "utf8");
		for (const token of new Set(idTokens(text))) if (real.has(digestOf(token))) found.push(`${relative(root, path)}: ${token.slice(0, 6)}…`);
		for (const token of new Set(domainTokens(text))) if (domains.has(digestOf(token))) found.push(`${relative(root, path)}: domain ${token.slice(0, 6)}…`);
	}
	assert.deepEqual(found, []);
});

test("the guard sees an id shaped like the real ones", () => {
	assert.deepEqual(idTokens("x 0123456789abcdef0123456789abcdef <a1b2c3@mail.example> 5cbda523-8196-45d8-a378-46bea1170b9e"),
		["0123456789abcdef0123456789abcdef", "a1b2c3@mail.example", "5cbda523-8196-45d8-a378-46bea1170b9e"]);
});

test("a correspondent's address is guarded; our own mailboxes and role senders are not", () => {
	assert.deepEqual(idTokens("ask joe@client.example"), ["joe@client.example"]);
	assert.equal(isPersonAddress("Joe@Client.example"), true);
	assert.equal(isPersonAddress("someone@wiserchat.ai"), false);
	assert.equal(isPersonAddress("firebase-noreply@google.com"), false);
	assert.equal(isPersonAddress("owner@gmail.com", new Set(["owner@gmail.com"])), false);
});

test("the guard sees customer domains in bare literals, addresses and subdomains", () => {
	assert.deepEqual(new Set(domainTokens('"Client.Example" a@host.client.example')), new Set(["client.example", "host.client.example"]));
});
