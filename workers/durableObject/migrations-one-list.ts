import { classifyMessage } from "../lib/classify-message.ts";
import type { Migration } from "./migrations.ts";

/** The folders that stay; any other row in `folders` was a custom folder. */
const SYSTEM_FOLDERS = "'inbox', 'sent', 'draft', 'outbox', 'snoozed', 'archive', 'trash', 'spam', '_cancelled_outbound'";

type RuleAction = { kind: string; folderId?: string };

/**
 * v12, one list (applied by Hesham, never by an agent). No mail moves out of sight and none is lost:
 * - Suspicious and Spam become one Junk (stored as 'spam'); mail whose From domain failed its own DMARC check joins it.
 * - Mail filed in a custom folder lands in Archive; the custom folders go.
 * - Labels and Star go. Labelled or starred mail stays exactly where it is; only the tag is dropped.
 * - Rules keep only what still exists: archiving. A rule that only labelled or starred has nothing left to do and goes.
 *   The tables that tracked each rule's folders and labels go with the choice of folder.
 * - Conversations carry the Brief's one line for the row, and whether a first-contact sender's mail is outreach.
 * - A sender allowed or blocked once is remembered here.
 */
export const oneListMigrations: Migration[] = [{
	name: "54_one_list",
	sql: `
		UPDATE emails SET folder_id = 'spam' WHERE folder_id = 'suspicious';
		UPDATE emails SET folder_id = 'archive' WHERE folder_id NOT IN (${SYSTEM_FOLDERS}, 'suspicious');
		UPDATE emails SET snooze_source_folder_id = CASE WHEN snooze_source_folder_id = 'suspicious' THEN 'spam' ELSE 'archive' END
			WHERE snooze_source_folder_id IS NOT NULL AND snooze_source_folder_id NOT IN (${SYSTEM_FOLDERS});
		UPDATE emails SET previous_folder_id = CASE WHEN previous_folder_id = 'suspicious' THEN 'spam' ELSE 'archive' END
			WHERE previous_folder_id IS NOT NULL AND previous_folder_id NOT IN (${SYSTEM_FOLDERS});
		UPDATE folders SET name = 'Junk' WHERE id = 'spam';

		DROP TRIGGER IF EXISTS mailbox_changes_labels_insert;
		DROP TRIGGER IF EXISTS mailbox_changes_labels_update;
		DROP TRIGGER IF EXISTS mailbox_changes_labels_delete;
		DROP TRIGGER IF EXISTS mailbox_changes_email_labels_insert;
		DROP TRIGGER IF EXISTS mailbox_changes_email_labels_update;
		DROP TRIGGER IF EXISTS mailbox_changes_email_labels_delete;
		DROP TABLE IF EXISTS automation_run_label_refs;
		DROP TABLE IF EXISTS automation_rule_label_refs;
		DROP TABLE IF EXISTS automation_run_folder_refs;
		DROP TABLE IF EXISTS automation_rule_folder_refs;
		DROP TABLE IF EXISTS email_labels;
		DROP TABLE IF EXISTS labels;
		DROP TABLE IF EXISTS resource_create_operations;
		ALTER TABLE emails DROP COLUMN starred;

		ALTER TABLE conversations ADD COLUMN brief_line TEXT;
		ALTER TABLE conversations ADD COLUMN brief_line_email_id TEXT;
		ALTER TABLE conversations ADD COLUMN outreach INTEGER CHECK(outreach IS NULL OR outreach IN (0, 1));
		CREATE TABLE sender_decisions (
			address TEXT PRIMARY KEY COLLATE NOCASE,
			decision TEXT NOT NULL CHECK(decision IN ('allowed', 'blocked')),
			decided_at TEXT NOT NULL
		) WITHOUT ROWID;
	`,
	after(sql) {
		const versions = [...sql.exec<{ rule_id: string; version: number; definition_json: string }>(
			"SELECT rule_id, version, definition_json FROM automation_rule_versions")];
		const emptied = new Set<string>();
		for (const row of versions) {
			const definition = JSON.parse(row.definition_json) as { actions: RuleAction[] };
			const archives = definition.actions.some((action) => action.kind === "move_to_folder");
			const kept = archives ? [{ kind: "move_to_folder", folderId: "archive" }] : [];
			if (JSON.stringify(kept) === JSON.stringify(definition.actions)) continue;
			if (!kept.length) {
				emptied.add(row.rule_id);
				continue;
			}
			sql.exec("UPDATE automation_rule_versions SET definition_json = ? WHERE rule_id = ? AND version = ?",
				JSON.stringify({ ...definition, actions: kept }), row.rule_id, row.version);
		}
		for (const rule of emptied) sql.exec("DELETE FROM automation_rules WHERE id = ?", rule);
		sql.exec(`DELETE FROM folders WHERE id NOT IN (${SYSTEM_FOLDERS})`);

		const inbox = [...sql.exec<{ id: string; sender: string | null; sender_name: string | null; subject: string | null; raw_headers: string | null }>(
			"SELECT id, sender, sender_name, subject, raw_headers FROM emails WHERE folder_id = 'inbox'")];
		for (const row of inbox) {
			const mail = { sender: row.sender ?? "", senderName: row.sender_name ?? undefined, subject: row.subject ?? "", rawHeaders: row.raw_headers };
			if (classifyMessage(mail).authenticity === "lookalike") sql.exec("UPDATE emails SET folder_id = 'spam' WHERE id = ?", row.id);
		}
	},
}];
