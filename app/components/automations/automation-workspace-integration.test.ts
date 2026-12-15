import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./AutomationWorkspace.tsx", import.meta.url), "utf8");
const route = await readFile(new URL("./Rules.tsx", import.meta.url), "utf8");

test("Automations exposes URL-owned Rules and Run history without action replay", () => {
	assert.match(source, /automationTabFromParams\(searchParams\)/);
	assert.match(source, /<PageTabs tabs=\{MODE_TABS\}/);
	assert.match(source, /Run History/);
	assert.doesNotMatch(source, /Replay|Apply to existing|Run again/);
	assert.match(source, /useAutomationRun\(mailboxId, selectedRunId/);
	assert.match(source, /Version \{result\.ruleVersion\}/);
	assert.match(source, /fetchNextPage/);
	assert.match(source, /Load older runs/);
	assert.match(source, /Older Runs Could Not Load/);
	assert.match(source, /cancelRefetch: false/);
});

test("Shared read-only and safety copy remain visible product contracts", () => {
	assert.match(source, /Sending stays with you/);
	assert.match(source, /These rules are shared by everyone with access/);
	assert.match(source, /You have read-only access/);
	assert.match(source, /Nothing will change/);
});

test("direct 403 suppresses the complete Automation surface before exit", () => {
	assert.match(route, /setRevoked\(true\)/);
	assert.match(route, /if \(revoked \|\| supportingAccessRevoked\) return/);
	assert.match(route, /Returning to your Inbox\./);
	assert.match(route, /exitRevokedMailbox/);
});

test("create uses order concurrency and zero-result acknowledgment is stored by re-test", () => {
	assert.match(source, /expectedOrderRevision: orderRevision/);
	assert.match(source, /void runTest\(true\)/);
	assert.match(source, /No recent messages matched/);
});

test("dry-run recovery preserves one operation through uncertainty and labels exact replay", () => {
	assert.match(source, /new CreateOperationIdentity\(\)/);
	assert.match(source, /automationDryRunIntent\(/);
	assert.match(source, /invalidateIfIntentChanged\(intent\)/);
	assert.match(source, /if \(!recovering\) setTest\(null\)/);
	assert.match(source, /operationId/);
	assert.match(source, /dryRunIdentity\.current\.invalidate\(\)/);
	assert.match(source, /caught\.status < 500/);
	assert.match(source, /testError && <p[\s\S]{0,160}role="alert"/);
	assert.match(source, /aria-label="Close rule editor"[\s\S]{0,180}disabled=\{pending\}/);
	assert.match(source, /variant="secondary" onClick=\{onClose\} disabled=\{pending\}/);
	assert.match(source, /<fieldset disabled=\{pending\}/);
	assert.match(source, /<fieldset disabled=\{editorPending\} className="contents">/);
	assert.match(source, /onPendingChange=\{setEditorPending\}/);
});

test("rule lifecycle history is visible and restore remains draft-only", () => {
	assert.match(source, /useAutomationRuleVersions\(mailboxId, rule\?\.id \?\? null/);
	assert.match(source, /useAutomationRuleTests\(mailboxId, rule\?\.id \?\? null/);
	assert.match(source, /Version and Test History/);
	assert.match(source, /Restore as draft/);
	assert.match(source, /Restoring a version makes it a new draft/);
	assert.match(source, /expectedRevision: rule\.revision/);
	assert.match(source, /No recent messages matched/);
});

test("supporting resource revocation exits before the workspace mounts", () => {
	assert.match(route, /failureReason/);
	assert.match(route, /error instanceof ApiError && error\.status === 403/);
	assert.match(route, /if \(revoked \|\| supportingAccessRevoked\) return/);
});

test("the Rules tab speaks the house: no internal words, no spinners, no negatives", () => {
	for (const text of [source, route]) {
		assert.doesNotMatch(text, /Ruleset generation|fingerprint|acknowledgment stored|dry-run evidence|Inspect saved definitions|Recovered the completed test|readableAutomationCode|Returning to Mailboxes|\bLoader\b|function (StateMessage|ErrorState)|"Never"|"Unavailable"|"none"|\(No subject\)|<input|<label|role="tablist"|<h1/);
	}
	assert.match(source, /<Switch label="On"/);
	assert.match(source, /Rules you make show here\./);
	for (const title of ["Rules Could Not Load", "Run History Could Not Load", "Run Details Could Not Load", "Recent Tests", "Test This Rule"]) assert.match(source, new RegExp(title));
});
