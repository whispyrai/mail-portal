import { createHash } from "node:crypto";
import { canonicalAutomationRuleDefinition } from "../../shared/automation-rules.ts";
import type { Migration } from "./migrations-runner.ts";

/**
 * 62: one name per list. A rule's action named Done by its old id, "archive"; every stored version now names it "done",
 * the id the rule schema reads. A version's fingerprint is the hash of its definition: enabling a draft looks up its
 * passing test by the stored fingerprint, while a new test hashes the definition it reads. So every version whose
 * definition was rewritten (here or by 54) gets the fingerprint of what it now says, and its tests follow it: a draft
 * that passed its test can still be turned on, and one tested after this can be too.
 */
export const vocabularyMigrations: Migration[] = [{
	name: "62_one_vocabulary",
	sql: `UPDATE automation_rule_versions
		SET definition_json = replace(definition_json, '"folderId":"archive"', '"folderId":"done"')
		WHERE definition_json LIKE '%"folderId":"archive"%';`,
	after(sql) {
		const versions = [...sql.exec<{ rule_id: string; version: number; definition_json: string; definition_fingerprint: string }>(
			"SELECT rule_id, version, definition_json, definition_fingerprint FROM automation_rule_versions")];
		for (const row of versions) {
			let fingerprint: string;
			try {
				fingerprint = createHash("sha256").update(canonicalAutomationRuleDefinition(JSON.parse(row.definition_json))).digest("hex");
			} catch {
				// A definition the schema no longer reads is refused where it is used; its fingerprint stays as stored.
				continue;
			}
			if (fingerprint === row.definition_fingerprint) continue;
			sql.exec("UPDATE automation_rule_versions SET definition_fingerprint = ? WHERE rule_id = ? AND version = ?",
				fingerprint, row.rule_id, row.version);
			sql.exec("UPDATE automation_rule_tests SET definition_fingerprint = ? WHERE rule_id = ? AND definition_fingerprint = ?",
				fingerprint, row.rule_id, row.definition_fingerprint);
		}
	},
}];
