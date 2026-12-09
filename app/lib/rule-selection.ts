import { AUTOMATION_RULE_LIMITS } from "../../shared/automation-rules.ts";
import type { Email } from "~/types";

/** What "Make a rule" carries from a selection to the rule editor: the conversations it tests, and each sender. */
export type RuleSelection = {
	ids: string[];
	senders: { address: string; count: number; subject: string }[];
};

export function ruleSelection(emails: readonly Email[]): RuleSelection {
	const senders = new Map<string, RuleSelection["senders"][number]>();
	for (const email of emails) {
		const address = email.sender.toLowerCase();
		const sender = senders.get(address);
		if (sender) sender.count += 1;
		else senders.set(address, { address, count: 1, subject: email.subject });
	}
	return {
		ids: emails.slice(0, AUTOMATION_RULE_LIMITS.dryRunSelection).map((email) => email.id),
		senders: [...senders.values()].sort((left, right) => right.count - left.count),
	};
}
