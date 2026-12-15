import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fingerprintAutomationRuleDefinition, type AutomationRuleDefinition } from "../../shared/automation-rules.ts";
import { createAutomationRulesModule } from "../lib/automation-rules/index.ts";
import { applySqliteMigrations, sqlStorage, transactions } from "../testing/sqlite-migrations.test.ts";
import { mailboxMigrations } from "./migrations.ts";

const at = mailboxMigrations.findIndex((migration) => migration.name === "62_one_vocabulary");
const definition = (name: string): AutomationRuleDefinition => ({
	schemaVersion: 1, name, match: "all", conditions: [{ kind: "sender_domain", operator: "is_any_of", values: ["example.com"] }],
	actions: [{ kind: "move_to_folder", folderId: "done" }], stopProcessing: false,
});

/** A rule as it stood while Done was still "archive": its words then, fingerprinted by the hash of those words. */
function asBefore(db: DatabaseSync, ruleId: string) {
	const { definition_json } = db.prepare("SELECT definition_json FROM automation_rule_versions WHERE rule_id = ?").get(ruleId) as { definition_json: string };
	const json = definition_json.replace('"folderId":"done"', '"folderId":"archive"');
	const fingerprint = createHash("sha256").update(json).digest("hex");
	db.prepare("UPDATE automation_rule_versions SET definition_json = ?, definition_fingerprint = ? WHERE rule_id = ?").run(json, fingerprint, ruleId);
	return { json, fingerprint };
}

/** A passing test of a rule's version, recorded under the fingerprint it was tested with. */
function passed(db: DatabaseSync, ruleId: string, json: string, fingerprint: string) {
	db.prepare(`INSERT INTO automation_rule_tests (id, actor_id, rule_id, rule_version, definition_json, definition_fingerprint,
		evaluated_count, matched_count, acknowledged_zero, result_json, created_at, expires_at)
		VALUES (?, 'usr_owner', ?, 1, ?, ?, 0, 0, 1, '{}', ?, ?)`)
		.run(`test_${ruleId}_${fingerprint.slice(0, 6)}`, ruleId, json, fingerprint, new Date().toISOString(), new Date(Date.now() + 3_600_000).toISOString());
}

test("62_one_vocabulary: draft rules still turn on after Done stops being \"archive\"", async () => {
	const db = new DatabaseSync(":memory:");
	applySqliteMigrations(db, mailboxMigrations.slice(0, at));
	const rules = createAutomationRulesModule({ storage: { sql: sqlStorage(db), ...transactions(db) } });
	const revision = (ruleId: string) => rules.listRules().find((rule) => rule.id === ruleId)!.revision;

	const testedBefore = await rules.createDraft({ definition: definition("Tested before the deploy"), actorId: "usr_owner", expectedOrderRevision: 0 });
	const testedAfter = await rules.createDraft({ definition: definition("Tested after the deploy"), actorId: "usr_owner", expectedOrderRevision: 1 });
	const before = asBefore(db, testedBefore.id);
	passed(db, testedBefore.id, before.json, before.fingerprint);
	asBefore(db, testedAfter.id);

	applySqliteMigrations(db, mailboxMigrations.slice(at));

	for (const rule of [testedBefore, testedAfter]) {
		const version = rules.listVersions(rule.id)[0]!;
		// The runtime reads what the rule says now; a test of it (which hashes the definition the screen reads) records
		// the fingerprint enabling looks for.
		const parsed = version.definition;
		assert.deepEqual(parsed.actions, [{ kind: "move_to_folder", folderId: "done" }]);
		assert.equal(version.definitionFingerprint, await fingerprintAutomationRuleDefinition(parsed));
	}

	// The test it passed before the deploy still counts.
	assert.equal(rules.enable({ ruleId: testedBefore.id, actorId: "usr_owner", expectedRevision: revision(testedBefore.id) }).state, "enabled");
	// A test run after the deploy lets it be turned on.
	const now = rules.listVersions(testedAfter.id)[0]!;
	passed(db, testedAfter.id, JSON.stringify(now.definition), await fingerprintAutomationRuleDefinition(now.definition));
	assert.equal(rules.enable({ ruleId: testedAfter.id, actorId: "usr_owner", expectedRevision: revision(testedAfter.id) }).state, "enabled");

	// Run again (a second deploy, a retried transaction): nothing changes.
	const versions = db.prepare("SELECT * FROM automation_rule_versions ORDER BY rule_id, version").all();
	const tests = db.prepare("SELECT * FROM automation_rule_tests ORDER BY id").all();
	db.prepare("DELETE FROM d1_migrations WHERE name = '62_one_vocabulary'").run();
	applySqliteMigrations(db, mailboxMigrations.slice(at, at + 1));
	assert.deepEqual(db.prepare("SELECT * FROM automation_rule_versions ORDER BY rule_id, version").all(), versions);
	assert.deepEqual(db.prepare("SELECT * FROM automation_rule_tests ORDER BY id").all(), tests);
});
