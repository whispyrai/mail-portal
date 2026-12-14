// Write the digests of every identifier in the real mail snapshots (message and conversation ids, Message-IDs,
// attachment ids and correspondent addresses) to real-snapshot-ids.txt, and customer domains to real-snapshot-domains.txt.
// Usage (on the box that has the private snapshots): node scripts/privacy/real-snapshot-digests.mjs <snapshot dir>...
import { execFileSync } from "node:child_process";
import { globSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { domainTokens, digestOf, isPersonAddress, normalizeId } from "./real-snapshot-guard.mjs";
import { FREE_MAIL, knownCompany } from "../../workers/lib/sender-identity.ts";

// The owner's addresses written in the deploy config are configuration, not a correspondent's.
const own = new Set((readFileSync(new URL("../../wrangler.jsonc", import.meta.url), "utf8").match(/[\w.+=$-]+@[\w-]+(?:\.[\w-]+)+/g) ?? []).map(normalizeId));
const ownDomains = new Set([...own].map((address) => address.split("@")[1]));
function addCustomerDomain(address) {
	const domain = normalizeId(address).split("@")[1];
	if (!domain || /\.(?:example|invalid|test)$/u.test(domain) || domain === "healthchecks.io" || ownDomains.has(domain)) return;
	const candidates = [...domainTokens(domain)];
	if (candidates.some((name) => FREE_MAIL.test(name) || knownCompany(name) || ownDomains.has(name))) return;
	// Drop public suffixes such as co.uk, keeping the organisation's label.
	for (const name of candidates) if (!/^(?:ac|co|com|edu|gov|net|org)\.[a-z]{2}$/u.test(name)) domainDigests.add(digestOf(name));
}

// Keep the digests already written: they may come from snapshots this box no longer has.
const idFile = new URL("./real-snapshot-ids.txt", import.meta.url);
const domainFile = new URL("./real-snapshot-domains.txt", import.meta.url);
const readDigests = (file) => new Set(readFileSync(file, "utf8").trim().split("\n").filter(Boolean));
const digests = readDigests(idFile);
const domainDigests = readDigests(domainFile);
for (const snapshot of process.argv.slice(2)) {
	for (const archive of readdirSync(snapshot).filter((name) => name.endsWith(".tar.zst"))) {
		const dir = mkdtempSync(join(tmpdir(), "real-ids-"));
		execFileSync("tar", ["--zstd", "-xf", join(snapshot, archive), "-C", dir, "--wildcards", "*MailboxDO/*.sqlite"]);
		for (const file of globSync("**/*MailboxDO/*.sqlite", { cwd: dir })) {
			const db = new DatabaseSync(join(dir, file), { readOnly: true });
			for (const row of db.prepare("SELECT id, thread_id, message_id FROM emails").iterate()) {
				for (const value of [row.id, row.thread_id, row.message_id]) if (value && normalizeId(value).length >= 12) digests.add(digestOf(value));
			}
			for (const row of db.prepare("SELECT folder_id, sender, recipient, cc, bcc FROM emails").iterate()) {
				const { folder_id: folder, ...addresses } = row;
				for (const [field, value] of Object.entries(addresses)) {
					for (const address of String(value ?? "").match(/[\w.+=$-]+@[\w-]+(?:\.[\w-]+)+/g) ?? []) {
						const person = isPersonAddress(address, own);
						if (person) digests.add(digestOf(address));
						if (person && field === "sender" || folder === "sent" && field !== "sender") addCustomerDomain(address);
					}
				}
			}
			for (const row of db.prepare("SELECT id FROM attachments").iterate()) if (row.id && row.id.length >= 12) digests.add(digestOf(row.id));
			db.close();
		}
	}
}
const writeDigests = (file, values) => writeFileSync(file, `${[...values].sort().join("\n")}\n`);
writeDigests(idFile, digests);
writeDigests(domainFile, domainDigests);
console.log(`${digests.size} identifiers, ${domainDigests.size} domains`);
