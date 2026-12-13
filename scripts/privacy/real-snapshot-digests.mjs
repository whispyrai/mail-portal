// Write the digests of every identifier in the real mail snapshots (message and conversation ids, Message-IDs,
// attachment ids) to real-snapshot-ids.txt, so the repo can be checked for them without holding them.
// Usage (on the box that has the private snapshots): node scripts/privacy/real-snapshot-digests.mjs <snapshot dir>...
import { execFileSync } from "node:child_process";
import { globSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { digestOf, normalizeId } from "./real-snapshot-guard.mjs";

const digests = new Set();
for (const snapshot of process.argv.slice(2)) {
	for (const archive of readdirSync(snapshot).filter((name) => name.endsWith(".tar.zst"))) {
		const dir = mkdtempSync(join(tmpdir(), "real-ids-"));
		execFileSync("tar", ["--zstd", "-xf", join(snapshot, archive), "-C", dir, "--wildcards", "*MailboxDO/*.sqlite"]);
		for (const file of globSync("**/*MailboxDO/*.sqlite", { cwd: dir })) {
			const db = new DatabaseSync(join(dir, file), { readOnly: true });
			for (const row of db.prepare("SELECT id, thread_id, message_id FROM emails").iterate()) {
				for (const value of [row.id, row.thread_id, row.message_id]) if (value && normalizeId(value).length >= 12) digests.add(digestOf(value));
			}
			for (const row of db.prepare("SELECT id FROM attachments").iterate()) if (row.id && row.id.length >= 12) digests.add(digestOf(row.id));
			db.close();
		}
		execFileSync("mv", [dir, join(tmpdir(), `${dir.split("/").at(-1)}-done`)]);
	}
}
writeFileSync(new URL("./real-snapshot-ids.txt", import.meta.url), `${[...digests].sort().join("\n")}\n`);
console.log(`${digests.size} identifiers`);
