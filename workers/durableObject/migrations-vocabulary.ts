import { txn, type Migration } from "./migrations-runner.ts";

/**
 * 62: one name per list. A rule's action named Done by its old id, "archive"; every stored version now names it "done",
 * the id the rule schema reads. A passing dry run was keyed by the old definition's fingerprint, so a draft rule is
 * tested again before it is turned on; enabled rules keep running unchanged.
 */
export const vocabularyMigrations: Migration[] = [{
	name: "62_one_vocabulary",
	sql: txn(`UPDATE automation_rule_versions
		SET definition_json = replace(definition_json, '"folderId":"archive"', '"folderId":"done"')
		WHERE definition_json LIKE '%"folderId":"archive"%';`),
}];
