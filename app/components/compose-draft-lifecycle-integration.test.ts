import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (relativePath: string) =>
	readFileSync(new URL(relativePath, import.meta.url), "utf8");

test("SPA navigation and browser Back cannot unmount unconfirmed or saving work", () => {
	const compose = read("./ComposeEmail.tsx");
	const form = read("../hooks/useComposeForm.ts");

	assert.match(compose, /useBlocker\([\s\S]*?isComposing && \(hasUnconfirmedWork/);
	assert.match(
		compose,
		/navigationBlocker\.state === "blocked"[\s\S]*?requestClose\(\(\) => navigationBlocker\.proceed\(\), startedInline.current\)/,
	);
	assert.match(compose, /navigationBlocker\.reset\(\)/);
	assert.match(
		form,
		/lifecycle\.phase === "saving"[\s\S]*?hasUnpersistedInitialDraft/,
	);
});

test("runtime recovery restores dirty lifecycle and pins the snapshot origin mailbox", () => {
	const form = read("../hooks/useComposeForm.ts");
	const recovery = read("../lib/compose-recovery.ts");

	// A recovered snapshot keeps its origin; an Undo-restored draft keeps the From it was sent with.
	assert.match(form, /recoveryAtMountRef\.current\?\.mailboxId \?\? composeOptions\.draftMailboxId \?\? \(sendsAsSelf \? own : mailboxId\)/);
	assert.match(
		form,
		/restoredComposeLifecycle\(recoveryAtMountRef\.current\.lifecycle\)/,
	);
	// The snapshot carries the edit-aware lifecycle, and is written from a commit
	// rather than during render, so rendering the composer stays side-effect free.
	assert.match(
		form,
		/useEffect\(\(\) => \{[\s\S]*?writeComposeRecovery\(\{[\s\S]*?lifecycle: composeRecoveryLifecycleForRender\([\s\S]*?baseline !== null && baseline !== renderFingerprint/,
	);
	assert.doesNotMatch(form, /^\tif \([\s\S]*?writeComposeRecovery/m);
	assert.match(
		form,
		/lifecycle\.phase === "failed" && recoveryAutosaveNeededRef\.current/,
	);
	assert.match(recovery, /localRevision: Math\.max/);
	assert.match(
		recovery,
		/phase: lifecycle\.phase === "failed" \? "failed" : "pending"/,
	);
});

test("terminal delivery replay never closes as a fresh queue and safe resend renews the draft revision", () => {
	const form = read("../hooks/useComposeSend.ts");

	assert.match(form, /planComposeEnqueueResult\(result\)/);
	assert.match(
		form,
		/enqueuePlan\.action === "renew_revision_and_resend"[\s\S]*?saveCurrentDraft\(true\)[\s\S]*?enqueueConfirmedDraft/,
	);
	assert.match(
		form,
		/enqueuePlan\.action !== "finish"[\s\S]*?setError\(message\)[\s\S]*?return/,
	);
	assert.match(
		form,
		/trackSend\(\{[\s\S]*?deliveryId: result\.deliveryId[\s\S]*?emailId: result\.id[\s\S]*?mailboxId: composeMailboxId/,
		"an accepted send must outlive this composer, which finishClose unmounts on the next line",
	);
	assert.doesNotMatch(form, /Submitting email/);
});
