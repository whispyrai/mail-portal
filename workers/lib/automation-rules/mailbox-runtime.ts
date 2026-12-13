import { Folders, InternalFolders } from "../../../shared/folders.ts";
import type {
	AutomationMessageSnapshot,
} from "../../../shared/automation-rules.ts";
import type { AutomationPlanningContext, AutomationRulesSql } from "./index.ts";

export const AUTOMATION_MAILBOX_RUNTIME_LIMITS = {
	dryRunMessages: 100,
} as const;

type MessageRow = {
	id: string;
	folderId: string;
	threadId: string | null;
	sender: string | null;
	subject: string | null;
	date: string | null;
};

function first<T extends Record<string, ArrayBuffer | string | number | null>>(
	sql: AutomationRulesSql,
	query: string,
	...bindings: (ArrayBuffer | string | number | null)[]
): T | null {
	return [...sql.exec<T>(query, ...bindings)][0] ?? null;
}

function messageRow(sql: AutomationRulesSql, messageId: string): MessageRow | null {
	return first<MessageRow>(sql,
		`SELECT id, folder_id AS folderId, thread_id AS threadId, sender, subject, date
		 FROM emails WHERE id = ? AND folder_id <> ? LIMIT 1`,
		messageId,
		InternalFolders.RETIRED_OUTBOUND,
	);
}

function snapshotForMessage(
	sql: AutomationRulesSql,
	message: MessageRow,
): AutomationMessageSnapshot {
	const conversationId = message.threadId ?? message.id;
	const attachments = [...sql.exec<{
		filename: string;
		disposition: string | null;
	}>(
		`SELECT filename, disposition FROM attachments
		 WHERE email_id = ? ORDER BY id ASC`,
		message.id,
	)].map((attachment) => ({
		filename: attachment.filename,
		disposition: attachment.disposition === "inline"
			? ("inline" as const)
			: ("attachment" as const),
	}));
	return {
		messageId: message.id,
		conversationId,
		folderId: message.folderId,
		senderAddress: message.sender ?? "",
		subject: message.subject ?? "",
		date: message.date ?? "",
		attachments,
	};
}

/** A rule acts on mail that arrives in a conversation the Inbox holds. */
function inInbox(sql: AutomationRulesSql, message: MessageRow, conversationId: string): boolean {
	return message.folderId === Folders.INBOX && first<{ place: string }>(sql,
		"SELECT place FROM conversation_state WHERE conversation_id = ?", conversationId)?.place === "inbox";
}

export function readAutomationPlanningContext(
	sql: AutomationRulesSql,
	messageId: string,
): AutomationPlanningContext | null {
	const message = messageRow(sql, messageId);
	if (!message) return null;
	const snapshot = snapshotForMessage(sql, message);
	return {
		snapshot,
		inInbox: inInbox(sql, message, snapshot.conversationId),
	};
}

/** The messages a rule test checks: the ones a person selected, or else the most recent incoming mail. */
export function readAutomationDryRunContexts(
	sql: AutomationRulesSql,
	now: number,
	selected?: readonly string[],
): AutomationPlanningContext[] {
	const cutoff = new Date(now - 30 * 24 * 60 * 60_000).toISOString();
	const ids = selected ?? [...sql.exec<{ id: string }>(
		`SELECT id FROM emails
		 WHERE recipient_memory_origin = 'live_inbound'
		   AND folder_id <> ? AND date >= ? AND date <= ?
		 ORDER BY date DESC, id DESC LIMIT ?`,
		InternalFolders.RETIRED_OUTBOUND,
		cutoff,
		new Date(now).toISOString(),
		AUTOMATION_MAILBOX_RUNTIME_LIMITS.dryRunMessages,
	)].map((row) => row.id);
	return ids.flatMap((id) => {
		const context = readAutomationPlanningContext(sql, id);
		return context ? [context] : [];
	});
}
