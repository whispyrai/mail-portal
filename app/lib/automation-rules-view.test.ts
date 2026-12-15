import assert from "node:assert/strict";
import test from "node:test";
import {
	automationTabFromParams,
	describeAutomationDefinition,
	paramsWithAutomationRule,
	paramsWithAutomationTab,
	automationRunFailure,
	automationRunOutcomeLabel,
} from "./automation-rules-view.ts";

test("automation tabs are URL-owned and invalid values safely select Rules", () => {
	assert.equal(automationTabFromParams(new URLSearchParams("tab=runs")), "runs");
	assert.equal(automationTabFromParams(new URLSearchParams("tab=unknown")), "rules");
	assert.equal(paramsWithAutomationTab(new URLSearchParams("rule=r1&compose=new"), "runs").toString(), "tab=runs");
});

test("opening and closing a rule preserves unrelated URL state", () => {
	const opened = paramsWithAutomationRule(new URLSearchParams("q=keep"), "r1");
	assert.equal(opened.get("q"), "keep");
	assert.equal(opened.get("rule"), "r1");
	assert.equal(paramsWithAutomationRule(opened, null).toString(), "q=keep");
});

test("plain-language definitions read as the one action rules have", () => {
	const description = describeAutomationDefinition({
		schemaVersion: 1,
		name: "Invoices",
		match: "all",
		conditions: [{ kind: "sender_domain", operator: "is_any_of", values: ["vendor.test"] }],
		actions: [{ kind: "move_to_folder", folderId: "done" }],
		stopProcessing: false,
	});
	assert.equal(description, "When Sender domain is any of “vendor.test”, mark the Inbox conversation Done.");
});

test("run outcomes and failures read as sentences, never as their codes", () => {
	assert.equal(automationRunOutcomeLabel("stopped"), "Skipped because an earlier rule stops later rules");
	assert.equal(automationRunFailure("attempts_exhausted"), "It stopped after several tries.");
	assert.equal(automationRunFailure("constructor"), "It could not finish.");
});
