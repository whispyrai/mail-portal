import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (relativePath: string) =>
	readFileSync(new URL(relativePath, import.meta.url), "utf8");

test("cached mailbox signatures initialize once at the pinned origin while Draft bodies remain authoritative", () => {
	const form = read("../hooks/useComposeForm.ts") + read("../hooks/useComposeSignature.ts");
	const initialization = read("../lib/compose-initialization.ts");
	assert.match(form, /useMailboxSignatureSettings\(composeMailboxId\)/);
	assert.match(form, /signatureSnapshotRef/);
	assert.match(initialization, /insertComposeSignature/);
	assert.match(initialization, /FORWARDED_MESSAGE_MARKER/);
	assert.doesNotMatch(form, /getSignatureBlock/);
	assert.doesNotMatch(form, /currentMailbox\?\.settings.*signature/);
	const draftBranch = initialization.match(
		/if \(draft\) \{([\s\S]*?)\n\t\}\n\n\tif \(!original\)/,
	)?.[1];
	assert.ok(draftBranch);
	assert.match(draftBranch, /body: draft\.body \|\| ""/);
	assert.doesNotMatch(
		draftBranch,
		/insertComposeSignature|withInitialSignature/,
	);
});
