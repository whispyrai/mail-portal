import type {
	AutomationRuleCondition,
	AutomationRuleDefinition,
	AutomationRuleState,
	AutomationRunResultOutcome,
	AutomationRunState,
} from "../../shared/automation-rules.ts";

export type AutomationTab = "rules" | "runs";

export function automationTabFromParams(params: URLSearchParams): AutomationTab {
	return params.get("tab") === "runs" ? "runs" : "rules";
}

export function paramsWithAutomationTab(
	params: URLSearchParams,
	tab: AutomationTab,
): URLSearchParams {
	const next = new URLSearchParams(params);
	if (tab === "rules") next.delete("tab");
	else next.set("tab", tab);
	next.delete("rule");
	next.delete("compose");
	return next;
}

export function paramsWithAutomationRule(
	params: URLSearchParams,
	ruleId: string | null,
	compose = false,
): URLSearchParams {
	const next = new URLSearchParams(params);
	next.delete("tab");
	if (ruleId) next.set("rule", ruleId);
	else next.delete("rule");
	if (compose) next.set("compose", "new");
	else next.delete("compose");
	return next;
}

const RULE_STATE_LABELS: Record<AutomationRuleState, string> = {
	draft: "Draft",
	enabled: "Enabled",
	disabled: "Disabled",
	needs_attention: "Needs attention",
	archived: "Removed",
};

const RUN_STATE_LABELS: Record<AutomationRunState, string> = {
	pending: "Waiting",
	processing: "Running",
	no_match: "No rule matched",
	applied: "Marked Done",
	applied_with_skips: "Marked Done, some rules skipped",
	failed: "Failed",
};

const RUN_OUTCOME_LABELS: Record<AutomationRunResultOutcome, string> = {
	not_matched: "No match",
	applied: "Marked Done",
	already_satisfied: "Already Done",
	skipped_conflict: "Skipped because the conversation changed at the same moment",
	skipped_invalid_target: "Skipped because this version of the rule could not be used",
	skipped_scope_changed: "Skipped because the conversation had left the Inbox",
	stopped: "Skipped because an earlier rule stops later rules",
};

const RUN_FAILURES = new Map([
	["attempts_exhausted", "It stopped after several tries."],
	["capture_failed", "The message could not be read when it arrived."],
	["invalid_captured_definition", "A rule could not be used as it was saved."],
	["inbox_scope_changed", "The conversation had left the Inbox."],
	["scope_or_definition_invalid", "The conversation had left the Inbox, or a rule could not be used as it was saved."],
]);

export function automationRuleStateLabel(state: AutomationRuleState): string {
	return RULE_STATE_LABELS[state];
}

export function automationRunStateLabel(state: AutomationRunState): string {
	return RUN_STATE_LABELS[state];
}

export function automationRunOutcomeLabel(outcome: AutomationRunResultOutcome): string {
	return RUN_OUTCOME_LABELS[outcome];
}

export function automationRunFailure(category: string): string {
	return RUN_FAILURES.get(category) ?? "It could not finish.";
}

function quotedList(values: readonly string[]): string {
	return values.map((value) => `“${value}”`).join(", ");
}

export function describeAutomationCondition(
	condition: AutomationRuleCondition,
): string {
	switch (condition.kind) {
		case "sender_address":
			return `Sender address ${condition.operator === "is_any_of" ? "is any of" : "is not any of"} ${quotedList(condition.values)}`;
		case "sender_domain":
			return `Sender domain ${condition.operator === "is_any_of" ? "is any of" : "is not any of"} ${quotedList(condition.values)}`;
		case "subject": {
			const operator = {
				equals: "equals",
				contains: "contains",
				starts_with: "starts with",
				does_not_contain: "does not contain",
			}[condition.operator];
			return `Subject ${operator} “${condition.value}”`;
		}
		case "attachment_presence":
			return condition.operator === "has"
				? "Message has an attachment"
				: "Message does not have an attachment";
		case "attachment_filename":
			return condition.operator === "contains"
				? `Attachment filename contains “${condition.value}”`
				: `Attachment filename ends with ${quotedList(condition.values)}`;
		case "every_incoming":
			return "Every incoming message";
	}
	throw new Error("Unsupported Automation condition");
}

export function describeAutomationDefinition(
	definition: AutomationRuleDefinition,
): string {
	const joiner = definition.match === "all" ? " and " : " or ";
	const conditions = definition.conditions
		.map((condition) => describeAutomationCondition(condition))
		.join(joiner);
	return `When ${conditions}, mark the Inbox conversation Done.`;
}
