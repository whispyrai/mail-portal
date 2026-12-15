// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0


import { tableColumns, hasTable, tablesPresent, txn, type Migration } from "./migrations-runner.ts";

/** Mailbox migrations 29–43: draft and resource operations, inbound durability, outbound reliability, deletion authority. */
export const durabilityMigrations: Migration[] = [
  {
    name: "29_retain_draft_create_operations",
    sql: txn(`
			CREATE TABLE draft_create_operations (
				create_key TEXT PRIMARY KEY,
				fingerprint TEXT NOT NULL,
				draft_id TEXT NOT NULL,
				draft_version INTEGER NOT NULL,
				state TEXT NOT NULL CHECK(state IN (
					'active', 'discarded', 'consumed', 'deleted', 'unavailable'
				)),
				updated_at TEXT NOT NULL
			);
			CREATE INDEX idx_draft_create_operations_draft_id
				ON draft_create_operations(draft_id);
			INSERT INTO draft_create_operations(
				create_key, fingerprint, draft_id, draft_version, state, updated_at
			)
			SELECT
				draft_create_key,
				draft_create_fingerprint,
				id,
				draft_version,
				CASE WHEN folder_id = 'draft' THEN 'active' ELSE 'unavailable' END,
				COALESCE(date, datetime('now'))
			FROM emails
			WHERE draft_create_key IS NOT NULL
			  AND draft_create_fingerprint IS NOT NULL;
		`),
  },
  {
    name: "30_add_draft_save_operations",
    sql: txn(`
			CREATE TABLE draft_save_operations (
				save_key TEXT PRIMARY KEY,
				fingerprint TEXT NOT NULL,
				draft_id TEXT NOT NULL,
				expected_version INTEGER NOT NULL,
				state TEXT NOT NULL CHECK(state IN ('claimed', 'committed', 'aborted')),
				destination_keys TEXT NOT NULL DEFAULT '[]',
				committed_version INTEGER,
				claim_expires_at INTEGER NOT NULL,
				updated_at TEXT NOT NULL
			);
			CREATE INDEX idx_draft_save_operations_revision
				ON draft_save_operations(draft_id, expected_version, state);
		`),
  },
  {
    name: "31_add_draft_save_claim_token",
    sql: txn(`
			ALTER TABLE draft_save_operations ADD COLUMN claim_token TEXT;
		`),
  },
  {
    name: "32_index_draft_save_retention",
    sql: txn(`
			CREATE INDEX idx_draft_save_operations_retention
				ON draft_save_operations(updated_at, save_key)
				WHERE state IN ('committed', 'aborted');
		`),
  },
  {
    name: "33_add_draft_save_cleanup_intents",
    sql: txn(`
			CREATE TABLE draft_save_cleanup_intents (
				claim_token TEXT PRIMARY KEY,
				draft_id TEXT NOT NULL,
				destination_keys TEXT NOT NULL,
				next_attempt_at INTEGER NOT NULL,
				verify_until INTEGER NOT NULL,
				attempts INTEGER NOT NULL DEFAULT 0,
				updated_at TEXT NOT NULL
			);
			CREATE INDEX idx_draft_save_cleanup_due
				ON draft_save_cleanup_intents(next_attempt_at, claim_token);
		`),
  },
  {
    name: "34_add_draft_update_operations",
    sql: txn(`
			CREATE TABLE draft_update_operations (
				update_key TEXT PRIMARY KEY,
				fingerprint TEXT NOT NULL,
				draft_id TEXT NOT NULL,
				previous_version INTEGER NOT NULL CHECK(previous_version >= 1),
				result_version INTEGER NOT NULL
					CHECK(result_version = previous_version + 1),
				committed_at TEXT NOT NULL
			);
			CREATE INDEX idx_draft_update_operations_result
				ON draft_update_operations(draft_id, result_version);
		`),
  },
  {
    name: "35_add_resource_create_operations",
    sql: txn(`
				CREATE TABLE resource_create_operations (
					operation_key TEXT PRIMARY KEY CHECK(length(operation_key) = 64),
					resource_kind TEXT NOT NULL CHECK(resource_kind IN ('folder', 'label')),
					fingerprint TEXT NOT NULL CHECK(length(fingerprint) = 64),
				resource_id TEXT NOT NULL,
				state TEXT NOT NULL CHECK(state IN ('active', 'superseded', 'unavailable')),
				updated_at TEXT NOT NULL
			);
			CREATE INDEX idx_resource_create_operations_resource
				ON resource_create_operations(resource_kind, resource_id);
				CREATE INDEX idx_resource_create_operations_retention
					ON resource_create_operations(updated_at, operation_key)
					WHERE state IN ('superseded', 'unavailable');
		`),
  },
  {
    name: "36_add_inbound_durability",
	classify: (sql) => {
		const attachmentColumns = tableColumns(sql, "attachments");
		const deletionColumns = tableColumns(sql, "r2_deletion_outbox");
		const finalTables = [
			"inbound_derived_content_state",
			"inbound_derived_content_repair_attempts",
			"inbound_derived_content_retired_attempts",
			"r2_retired_key_fences",
			"import_promotion_intents",
			"import_promotion_intent_objects",
		] as const;
		if (
			attachmentColumns.has("r2_key") &&
			deletionColumns.has("state") &&
			deletionColumns.has("claim_generation") &&
			tablesPresent(sql, finalTables)
		) {
			return "satisfied";
		}
		const deployedTables = [
			"email_deletion_tombstones",
			"inbound_terminal_failures",
			"email_body_objects",
			"r2_deletion_outbox",
		] as const;
		if (
			attachmentColumns.has("r2_key") &&
			tablesPresent(sql, deployedTables) &&
			!deletionColumns.has("state") &&
			tableColumns(sql, "inbound_terminal_failures").has("queue_message_id")
		) {
			return "superseded";
		}
		if (
			!attachmentColumns.has("r2_key") &&
			deployedTables.every((table) => !hasTable(sql, table)) &&
			finalTables.every((table) => !hasTable(sql, table))
		) {
			return "apply";
		}
		return "invalid";
	},
    sql: txn(`
			ALTER TABLE attachments ADD COLUMN r2_key TEXT;

			CREATE TABLE email_deletion_tombstones (
				id TEXT PRIMARY KEY,
				deleted_at TEXT NOT NULL DEFAULT (datetime('now'))
			);

			CREATE TABLE inbound_terminal_failures (
				id TEXT PRIMARY KEY,
				queue_ref TEXT NOT NULL
					CHECK(length(queue_ref) = 16 AND queue_ref NOT GLOB '*[^0-9a-f]*'),
				attempts INTEGER NOT NULL CHECK(attempts >= 0),
				error_code TEXT NOT NULL CHECK(error_code = 'QUEUE_RETRY_EXHAUSTED'),
				recorded_at TEXT NOT NULL DEFAULT (datetime('now'))
			);

			CREATE TABLE email_body_objects (
				id TEXT PRIMARY KEY,
				email_id TEXT NOT NULL REFERENCES emails(id) ON DELETE CASCADE,
				part_index INTEGER NOT NULL CHECK(part_index >= 0),
				content_type TEXT NOT NULL CHECK(content_type IN ('text/html', 'text/plain')),
				charset TEXT NOT NULL,
				r2_key TEXT NOT NULL UNIQUE,
				byte_length INTEGER NOT NULL CHECK(byte_length >= 0)
			);
			CREATE INDEX idx_email_body_objects_email_id
				ON email_body_objects(email_id, part_index);

			CREATE TABLE inbound_derived_content_state (
				email_id TEXT PRIMARY KEY REFERENCES emails(id) ON DELETE CASCADE,
				generation INTEGER NOT NULL DEFAULT 1 CHECK(generation >= 1),
				last_repair_marker_id TEXT,
				last_repaired_at TEXT
			);
				INSERT INTO inbound_derived_content_state (email_id)
				SELECT id FROM emails WHERE recipient_memory_origin = 'live_inbound';

				CREATE TABLE inbound_derived_content_repair_attempts (
					attempt_id TEXT PRIMARY KEY,
					email_id TEXT NOT NULL,
					expected_generation INTEGER NOT NULL CHECK(expected_generation >= 1),
					marker_id TEXT NOT NULL,
					command_fingerprint TEXT NOT NULL CHECK(length(command_fingerprint) = 64),
					outcome TEXT NOT NULL
						CHECK(outcome IN ('committed', 'rejected', 'abandoned')),
					result_generation INTEGER,
					recorded_at TEXT NOT NULL,
					CHECK(
						(outcome = 'committed' AND result_generation IS NOT NULL AND result_generation >= 1)
						OR (outcome <> 'committed' AND result_generation IS NULL)
					)
				);
				CREATE INDEX idx_inbound_repair_attempts_email
					ON inbound_derived_content_repair_attempts(email_id, recorded_at);

				CREATE TABLE r2_deletion_outbox (
				r2_key TEXT PRIMARY KEY,
				email_id TEXT NOT NULL,
				projection_attempt_id TEXT,
				state TEXT NOT NULL DEFAULT 'pending'
					CHECK(state IN ('pending', 'deleting')),
				claim_generation INTEGER NOT NULL DEFAULT 0
					CHECK(claim_generation >= 0),
				lease_token TEXT,
				lease_expires_at TEXT,
				attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),
				next_attempt_at TEXT NOT NULL DEFAULT (datetime('now')),
				last_error TEXT,
				created_at TEXT NOT NULL DEFAULT (datetime('now')),
				CHECK(
					(state = 'pending' AND lease_token IS NULL AND lease_expires_at IS NULL)
					OR (state = 'deleting' AND lease_token IS NOT NULL AND lease_expires_at IS NOT NULL)
				)
			);
			CREATE INDEX idx_r2_deletion_outbox_pending
				ON r2_deletion_outbox(state, next_attempt_at, r2_key);
			CREATE INDEX idx_r2_deletion_outbox_lease
				ON r2_deletion_outbox(state, lease_expires_at, r2_key);

			CREATE TABLE inbound_derived_content_retired_attempts (
				attempt_id TEXT PRIMARY KEY,
				email_id TEXT NOT NULL,
				retired_at TEXT NOT NULL,
				expires_at TEXT NOT NULL,
				reason TEXT NOT NULL CHECK(reason = 'r2_deletion_started')
			);
			CREATE INDEX idx_inbound_retired_attempts_expiry
				ON inbound_derived_content_retired_attempts(expires_at, attempt_id);

			CREATE TABLE r2_retired_key_fences (
				r2_key TEXT PRIMARY KEY,
				email_id TEXT NOT NULL,
				retired_at TEXT NOT NULL,
				reason TEXT NOT NULL CHECK(reason = 'r2_deletion_started')
			);

			CREATE TABLE import_promotion_intents (
				email_id TEXT NOT NULL,
				claim_token TEXT NOT NULL,
				object_count INTEGER NOT NULL CHECK(object_count >= 0),
				total_byte_length INTEGER NOT NULL
					CHECK(total_byte_length >= 0 AND total_byte_length <= 26214400),
				recorded_count INTEGER NOT NULL DEFAULT 0
					CHECK(recorded_count >= 0 AND recorded_count <= object_count),
				recorded_byte_length INTEGER NOT NULL DEFAULT 0
					CHECK(recorded_byte_length >= 0 AND recorded_byte_length <= total_byte_length),
				rolling_fingerprint TEXT NOT NULL CHECK(
					length(rolling_fingerprint) = 64
					AND rolling_fingerprint NOT GLOB '*[^0-9a-f]*'
				),
				last_append_start INTEGER,
				last_append_count INTEGER,
				state TEXT NOT NULL CHECK(state IN (
					'staging', 'recorded', 'reconciling', 'abandoned_watching',
					'finalized', 'integrity_blocked'
				)),
				proof_fingerprint TEXT CHECK(
					proof_fingerprint IS NULL OR (
						length(proof_fingerprint) = 64
						AND proof_fingerprint NOT GLOB '*[^0-9a-f]*'
					)
				),
				writer_closed INTEGER NOT NULL DEFAULT 0 CHECK(writer_closed IN (0, 1)),
				claim_generation INTEGER NOT NULL DEFAULT 0 CHECK(claim_generation >= 0),
				reconciliation_phase TEXT CHECK(reconciliation_phase IN ('validation', 'settlement')),
				reconciliation_cycle INTEGER NOT NULL DEFAULT 0 CHECK(reconciliation_cycle >= 0),
				validation_cursor INTEGER NOT NULL DEFAULT 0
					CHECK(validation_cursor >= 0 AND validation_cursor <= object_count),
				settlement_cursor INTEGER NOT NULL DEFAULT 0
					CHECK(settlement_cursor >= 0 AND settlement_cursor <= object_count),
				lease_token TEXT,
				lease_expires_at INTEGER,
				next_reconcile_at INTEGER NOT NULL,
				retained_count INTEGER,
				outboxed_count INTEGER,
				absent_count INTEGER,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				finalized_at INTEGER,
				PRIMARY KEY(email_id, claim_token),
				CHECK(
					(last_append_start IS NULL AND last_append_count IS NULL
					 AND recorded_count = 0)
					OR (last_append_start IS NOT NULL AND last_append_start >= 0
					 AND last_append_count IS NOT NULL AND last_append_count > 0
					 AND last_append_start + last_append_count = recorded_count)
				),
				CHECK(
					(state = 'reconciling' AND lease_token IS NOT NULL AND lease_expires_at IS NOT NULL)
					OR (state <> 'reconciling' AND lease_token IS NULL AND lease_expires_at IS NULL)
				),
				CHECK(
					(state = 'finalized' AND finalized_at IS NOT NULL
					 AND retained_count IS NOT NULL AND retained_count >= 0
					 AND outboxed_count IS NOT NULL AND outboxed_count >= 0
					 AND absent_count IS NOT NULL AND absent_count >= 0
					 AND retained_count + outboxed_count + absent_count = object_count
					 AND (writer_closed = 1 OR (
						retained_count = object_count
						AND outboxed_count = 0 AND absent_count = 0
					 )))
					OR (state <> 'finalized' AND finalized_at IS NULL
					 AND retained_count IS NULL AND outboxed_count IS NULL AND absent_count IS NULL)
				),
				CHECK(
					(state = 'staging' AND proof_fingerprint IS NULL
					 AND reconciliation_phase IS NULL AND reconciliation_cycle = 0
					 AND validation_cursor = 0 AND settlement_cursor = 0)
					OR (state IN ('recorded', 'reconciling', 'abandoned_watching')
					 AND proof_fingerprint = rolling_fingerprint
					 AND reconciliation_phase IN ('validation', 'settlement')
					 AND reconciliation_cycle > 0)
					OR (state = 'integrity_blocked'
					 AND proof_fingerprint = rolling_fingerprint
					 AND reconciliation_phase = 'validation'
					 AND reconciliation_cycle > 0)
					OR (state = 'finalized' AND proof_fingerprint = rolling_fingerprint
					 AND reconciliation_phase IS NULL AND reconciliation_cycle > 0)
				),
				CHECK(
					(reconciliation_phase = 'validation' AND settlement_cursor = 0)
					OR (reconciliation_phase = 'settlement'
					 AND validation_cursor = object_count)
					OR reconciliation_phase IS NULL
				)
			);
			CREATE INDEX idx_import_promotion_intents_due
				ON import_promotion_intents(state, next_reconcile_at, email_id, claim_token);
			CREATE INDEX idx_import_promotion_intents_lease
				ON import_promotion_intents(state, lease_expires_at, email_id, claim_token);

			CREATE TABLE import_promotion_intent_objects (
				email_id TEXT NOT NULL,
				claim_token TEXT NOT NULL,
				ordinal INTEGER NOT NULL CHECK(ordinal >= 0),
				r2_key TEXT NOT NULL UNIQUE,
				byte_length INTEGER NOT NULL
					CHECK(byte_length >= 0 AND byte_length <= 26214400),
				resolution TEXT NOT NULL CHECK(resolution IN (
					'pending', 'retained', 'outboxed', 'absent', 'integrity_blocked'
				)),
				observation_state TEXT CHECK(observation_state IN (
					'authoritative', 'unowned_present', 'absent'
				)),
				observation_cycle INTEGER CHECK(observation_cycle >= 0),
				observed_byte_length INTEGER CHECK(observed_byte_length >= 0),
				last_observed_at INTEGER,
				PRIMARY KEY(email_id, claim_token, ordinal),
				FOREIGN KEY(email_id, claim_token)
					REFERENCES import_promotion_intents(email_id, claim_token) ON DELETE CASCADE,
				CHECK(
					(observation_state IS NULL AND observation_cycle IS NULL
					 AND observed_byte_length IS NULL)
					OR (observation_state IN ('authoritative', 'unowned_present')
					 AND observation_cycle IS NOT NULL AND observed_byte_length IS NOT NULL)
					OR (observation_state = 'absent' AND observation_cycle IS NOT NULL
					 AND observed_byte_length IS NULL)
				)
			);
			CREATE INDEX idx_import_promotion_objects_resolution
				ON import_promotion_intent_objects(
					email_id, claim_token, resolution, last_observed_at, ordinal
				);
		`),
  },
	{
		name: "10_add_inbound_delivery_ledgers",
		classify: (sql) => {
			const names = [
				"email_deletion_tombstones",
				"inbound_push_claims",
				"inbound_terminal_failures",
			] as const;
			const present = names.filter((name) => hasTable(sql, name)).length;
			if (present === 0) return "apply";
			if (present === names.length) return "satisfied";
			if (
				hasTable(sql, "email_deletion_tombstones") &&
				hasTable(sql, "inbound_terminal_failures") &&
				hasTable(sql, "inbound_derived_content_state")
			) return "superseded";
			return "invalid";
		},
		sql: `
            CREATE TABLE IF NOT EXISTS email_deletion_tombstones (
                id TEXT PRIMARY KEY,
                deleted_at TEXT NOT NULL DEFAULT (datetime('now'))
            );
            CREATE TABLE IF NOT EXISTS inbound_push_claims (
                id TEXT PRIMARY KEY,
                claimed_at TEXT NOT NULL DEFAULT (datetime('now'))
            );
            CREATE TABLE IF NOT EXISTS inbound_terminal_failures (
                id TEXT PRIMARY KEY,
                queue_message_id TEXT NOT NULL,
                attempts INTEGER NOT NULL,
                error_code TEXT NOT NULL,
                recorded_at TEXT NOT NULL DEFAULT (datetime('now'))
            );
        `,
	},
	{
		name: "11_add_external_email_bodies",
		classify: (sql) => hasTable(sql, "email_body_objects") ? "satisfied" : "apply",
		sql: `
            CREATE TABLE IF NOT EXISTS email_body_objects (
                id TEXT PRIMARY KEY,
                email_id TEXT NOT NULL,
                part_index INTEGER NOT NULL,
                content_type TEXT NOT NULL,
                charset TEXT NOT NULL,
                r2_key TEXT NOT NULL,
                byte_length INTEGER NOT NULL,
                FOREIGN KEY(email_id) REFERENCES emails(id) ON DELETE CASCADE
            );
            CREATE INDEX IF NOT EXISTS idx_email_body_objects_email_id
                ON email_body_objects(email_id, part_index);
        `,
	},
	{
		name: "12_add_r2_deletion_outbox",
		classify: (sql) => hasTable(sql, "r2_deletion_outbox") ? "satisfied" : "apply",
		sql: `
			CREATE TABLE IF NOT EXISTS r2_deletion_outbox (
				r2_key TEXT PRIMARY KEY,
				email_id TEXT NOT NULL,
				attempts INTEGER NOT NULL DEFAULT 0,
				next_attempt_at TEXT NOT NULL DEFAULT (datetime('now')),
				last_error TEXT,
				created_at TEXT NOT NULL DEFAULT (datetime('now'))
			);
			CREATE INDEX IF NOT EXISTS idx_r2_deletion_outbox_due
				ON r2_deletion_outbox(next_attempt_at);
		`,
	},
	{
		name: "13_add_attachment_object_key",
		classify: (sql) => tableColumns(sql, "attachments").has("r2_key")
			? "satisfied"
			: "apply",
		sql: `ALTER TABLE attachments ADD COLUMN r2_key TEXT;`,
	},
	{
		name: "37_harden_outbound_reliability",
		sql: txn(`
			ALTER TABLE outbound_deliveries ADD COLUMN command_fingerprint TEXT;
			ALTER TABLE outbound_deliveries
				ADD COLUMN preflight_deferral_count INTEGER NOT NULL DEFAULT 0;
			ALTER TABLE outbound_deliveries ADD COLUMN dispatch_phase TEXT;
			ALTER TABLE outbound_deliveries ADD COLUMN active_attempt_id TEXT;
			ALTER TABLE outbound_deliveries
				ADD COLUMN accepted_attempt_count INTEGER NOT NULL DEFAULT 0;
			ALTER TABLE outbound_deliveries ADD COLUMN duplicate_acceptance_at TEXT;

			ALTER TABLE outbound_delivery_attempts
				ADD COLUMN provider_state TEXT NOT NULL DEFAULT 'none';
			ALTER TABLE outbound_delivery_attempts ADD COLUMN provider_event_at TEXT;
			ALTER TABLE outbound_delivery_attempts ADD COLUMN provider_event_id TEXT;

			CREATE TABLE outbound_provider_events (
				id TEXT PRIMARY KEY,
				attempt_id TEXT NOT NULL,
				ses_message_id TEXT NOT NULL,
				event_class TEXT NOT NULL,
				occurred_at TEXT NOT NULL,
				received_at TEXT NOT NULL,
				FOREIGN KEY(attempt_id)
					REFERENCES outbound_delivery_attempts(id) ON DELETE CASCADE
			);
			CREATE INDEX idx_outbound_provider_events_attempt
				ON outbound_provider_events(attempt_id, occurred_at, id);
		`),
	},
	{
		name: "38_reconcile_deployed_inbound_durability",
		classify: (sql) => {
			const deletionColumns = tableColumns(sql, "r2_deletion_outbox");
			const terminalColumns = tableColumns(sql, "inbound_terminal_failures");
			const finalTables = [
				"inbound_derived_content_state",
				"inbound_derived_content_repair_attempts",
				"inbound_derived_content_retired_attempts",
				"r2_retired_key_fences",
				"import_promotion_intents",
				"import_promotion_intent_objects",
			] as const;
			if (
				deletionColumns.has("state") &&
				deletionColumns.has("claim_generation") &&
				terminalColumns.has("queue_ref") &&
				tablesPresent(sql, finalTables)
			) {
				return "satisfied";
			}
			if (
				tableColumns(sql, "attachments").has("r2_key") &&
				deletionColumns.has("attempts") &&
				!deletionColumns.has("state") &&
				terminalColumns.has("queue_message_id") &&
				finalTables.every((table) => !hasTable(sql, table))
			) {
				return "apply";
			}
			return "invalid";
		},
		sql: txn(`
			ALTER TABLE inbound_terminal_failures
				RENAME TO _inbound_terminal_failures_deployed;
			CREATE TABLE inbound_terminal_failures (
				id TEXT PRIMARY KEY,
				queue_ref TEXT NOT NULL,
				attempts INTEGER NOT NULL,
				error_code TEXT NOT NULL,
				recorded_at TEXT NOT NULL DEFAULT (datetime('now'))
			);
			INSERT INTO inbound_terminal_failures (
				id, queue_ref, attempts, error_code, recorded_at
			)
			SELECT id, lower(hex(randomblob(8))), attempts, error_code, recorded_at
			FROM _inbound_terminal_failures_deployed;
			DROP TABLE _inbound_terminal_failures_deployed;

			ALTER TABLE r2_deletion_outbox ADD COLUMN projection_attempt_id TEXT;
			ALTER TABLE r2_deletion_outbox
				ADD COLUMN state TEXT NOT NULL DEFAULT 'pending';
			ALTER TABLE r2_deletion_outbox
				ADD COLUMN claim_generation INTEGER NOT NULL DEFAULT 0;
			ALTER TABLE r2_deletion_outbox ADD COLUMN lease_token TEXT;
			ALTER TABLE r2_deletion_outbox ADD COLUMN lease_expires_at TEXT;
			DROP INDEX IF EXISTS idx_r2_deletion_outbox_due;
			CREATE INDEX idx_r2_deletion_outbox_pending
				ON r2_deletion_outbox(state, next_attempt_at, r2_key);
			CREATE INDEX idx_r2_deletion_outbox_lease
				ON r2_deletion_outbox(state, lease_expires_at, r2_key);

			CREATE TABLE inbound_derived_content_state (
				email_id TEXT PRIMARY KEY REFERENCES emails(id) ON DELETE CASCADE,
				generation INTEGER NOT NULL DEFAULT 1 CHECK(generation >= 1),
				last_repair_marker_id TEXT,
				last_repaired_at TEXT
			);
			INSERT INTO inbound_derived_content_state (email_id)
				SELECT id FROM emails WHERE recipient_memory_origin = 'live_inbound';

			CREATE TABLE inbound_derived_content_repair_attempts (
				attempt_id TEXT PRIMARY KEY,
				email_id TEXT NOT NULL,
				expected_generation INTEGER NOT NULL CHECK(expected_generation >= 1),
				marker_id TEXT NOT NULL,
				command_fingerprint TEXT NOT NULL CHECK(length(command_fingerprint) = 64),
				outcome TEXT NOT NULL CHECK(outcome IN ('committed', 'rejected', 'abandoned')),
				result_generation INTEGER,
				recorded_at TEXT NOT NULL,
				CHECK(
					(outcome = 'committed' AND result_generation IS NOT NULL AND result_generation >= 1)
					OR (outcome <> 'committed' AND result_generation IS NULL)
				)
			);
			CREATE INDEX idx_inbound_repair_attempts_email
				ON inbound_derived_content_repair_attempts(email_id, recorded_at);

			CREATE TABLE inbound_derived_content_retired_attempts (
				attempt_id TEXT PRIMARY KEY,
				email_id TEXT NOT NULL,
				retired_at TEXT NOT NULL,
				expires_at TEXT NOT NULL,
				reason TEXT NOT NULL CHECK(reason = 'r2_deletion_started')
			);
			CREATE INDEX idx_inbound_retired_attempts_expiry
				ON inbound_derived_content_retired_attempts(expires_at, attempt_id);

			CREATE TABLE r2_retired_key_fences (
				r2_key TEXT PRIMARY KEY,
				email_id TEXT NOT NULL,
				retired_at TEXT NOT NULL,
				reason TEXT NOT NULL CHECK(reason = 'r2_deletion_started')
			);

			CREATE TABLE import_promotion_intents (
				email_id TEXT NOT NULL,
				claim_token TEXT NOT NULL,
				object_count INTEGER NOT NULL CHECK(object_count >= 0),
				total_byte_length INTEGER NOT NULL
					CHECK(total_byte_length >= 0 AND total_byte_length <= 26214400),
				recorded_count INTEGER NOT NULL DEFAULT 0
					CHECK(recorded_count >= 0 AND recorded_count <= object_count),
				recorded_byte_length INTEGER NOT NULL DEFAULT 0
					CHECK(recorded_byte_length >= 0 AND recorded_byte_length <= total_byte_length),
				rolling_fingerprint TEXT NOT NULL CHECK(
					length(rolling_fingerprint) = 64
					AND rolling_fingerprint NOT GLOB '*[^0-9a-f]*'
				),
				last_append_start INTEGER,
				last_append_count INTEGER,
				state TEXT NOT NULL CHECK(state IN (
					'staging', 'recorded', 'reconciling', 'abandoned_watching',
					'finalized', 'integrity_blocked'
				)),
				proof_fingerprint TEXT,
				writer_closed INTEGER NOT NULL DEFAULT 0 CHECK(writer_closed IN (0, 1)),
				claim_generation INTEGER NOT NULL DEFAULT 0 CHECK(claim_generation >= 0),
				reconciliation_phase TEXT,
				reconciliation_cycle INTEGER NOT NULL DEFAULT 0 CHECK(reconciliation_cycle >= 0),
				validation_cursor INTEGER NOT NULL DEFAULT 0,
				settlement_cursor INTEGER NOT NULL DEFAULT 0,
				lease_token TEXT,
				lease_expires_at INTEGER,
				next_reconcile_at INTEGER NOT NULL,
				retained_count INTEGER,
				outboxed_count INTEGER,
				absent_count INTEGER,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				finalized_at INTEGER,
				PRIMARY KEY(email_id, claim_token)
			);
			CREATE INDEX idx_import_promotion_intents_due
				ON import_promotion_intents(state, next_reconcile_at, email_id, claim_token);
			CREATE INDEX idx_import_promotion_intents_lease
				ON import_promotion_intents(state, lease_expires_at, email_id, claim_token);

			CREATE TABLE import_promotion_intent_objects (
				email_id TEXT NOT NULL,
				claim_token TEXT NOT NULL,
				ordinal INTEGER NOT NULL CHECK(ordinal >= 0),
				r2_key TEXT NOT NULL UNIQUE,
				byte_length INTEGER NOT NULL
					CHECK(byte_length >= 0 AND byte_length <= 26214400),
				resolution TEXT NOT NULL CHECK(resolution IN (
					'pending', 'retained', 'outboxed', 'absent', 'integrity_blocked'
				)),
				observation_state TEXT,
				observation_cycle INTEGER,
				observed_byte_length INTEGER,
				last_observed_at INTEGER,
				PRIMARY KEY(email_id, claim_token, ordinal),
				FOREIGN KEY(email_id, claim_token)
					REFERENCES import_promotion_intents(email_id, claim_token) ON DELETE CASCADE
			);
			CREATE INDEX idx_import_promotion_objects_resolution
				ON import_promotion_intent_objects(
					email_id, claim_token, resolution, last_observed_at, ordinal
				);
		`),
	},
	{
		name: "39_complete_outbound_reliability",
		classify: (sql) => {
			const delivery = tableColumns(sql, "outbound_deliveries");
			const events = tableColumns(sql, "outbound_provider_events");
			const cleanup = tableColumns(sql, "draft_save_cleanup_intents");
			const complete =
				delivery.has("cancellation_recovery_attempt_count") &&
				delivery.has("retry_origin_status") &&
				events.has("recipient_hashes_json") &&
				cleanup.has("state") &&
				cleanup.has("generation") &&
				hasTable(sql, "outbound_acceptance_recovery");
			if (complete) return "satisfied";
			const untouched =
				!delivery.has("cancellation_recovery_attempt_count") &&
				!delivery.has("retry_origin_status") &&
				!events.has("recipient_hashes_json") &&
				!cleanup.has("state") &&
				!hasTable(sql, "outbound_acceptance_recovery");
			return untouched ? "apply" : "invalid";
		},
		sql: txn(`
			ALTER TABLE outbound_deliveries
				ADD COLUMN cancellation_recovery_attempt_count INTEGER NOT NULL DEFAULT 0;
			ALTER TABLE outbound_deliveries ADD COLUMN retry_origin_status TEXT;
			ALTER TABLE outbound_provider_events
				ADD COLUMN recipient_hashes_json TEXT NOT NULL DEFAULT '[]';
			CREATE INDEX idx_draft_save_operations_expiry
				ON draft_save_operations(state, claim_expires_at, save_key);
			ALTER TABLE draft_save_cleanup_intents
				ADD COLUMN state TEXT NOT NULL DEFAULT 'pending';
			ALTER TABLE draft_save_cleanup_intents
				ADD COLUMN generation INTEGER NOT NULL DEFAULT 0;
			ALTER TABLE draft_save_cleanup_intents ADD COLUMN last_error_code TEXT;
			ALTER TABLE draft_save_cleanup_intents ADD COLUMN parked_at INTEGER;
			DROP INDEX idx_draft_save_cleanup_due;
			CREATE INDEX idx_draft_save_cleanup_due
				ON draft_save_cleanup_intents(state, next_attempt_at, claim_token);

			CREATE TABLE outbound_acceptance_recovery (
				delivery_id TEXT PRIMARY KEY,
				email_id TEXT NOT NULL,
				attempt_id TEXT,
				ses_message_id TEXT,
				accepted_at TEXT,
				source_draft_id TEXT,
				source_draft_version INTEGER,
				actor_kind TEXT NOT NULL,
				actor_id TEXT,
				state TEXT NOT NULL CHECK(state IN ('pending', 'retrying', 'parked', 'completed')),
				generation INTEGER NOT NULL DEFAULT 0 CHECK(generation >= 0),
				attempt_count INTEGER NOT NULL DEFAULT 0 CHECK(attempt_count >= 0),
				next_attempt_at TEXT,
				message_projected_at TEXT,
				draft_consumed_at TEXT,
				last_error_code TEXT,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL,
				completed_at TEXT,
				FOREIGN KEY(delivery_id) REFERENCES outbound_deliveries(id) ON DELETE CASCADE,
				CHECK(
					(source_draft_id IS NULL AND source_draft_version IS NULL)
					OR (source_draft_id IS NOT NULL AND source_draft_version >= 1)
				)
			);
			CREATE INDEX idx_outbound_acceptance_recovery_due
				ON outbound_acceptance_recovery(state, next_attempt_at, delivery_id);
			INSERT INTO outbound_acceptance_recovery (
				delivery_id, email_id, attempt_id, ses_message_id, accepted_at,
				source_draft_id, source_draft_version, actor_kind, actor_id,
				state, next_attempt_at, last_error_code, created_at, updated_at
			)
			SELECT od.id, od.email_id,
				(SELECT oda.id FROM outbound_delivery_attempts oda
				 WHERE oda.delivery_id = od.id AND oda.status = 'accepted'
				 ORDER BY oda.attempt_number ASC LIMIT 1),
				od.ses_message_id, od.sent_at,
				od.source_draft_id, od.source_draft_version,
				CASE WHEN od.actor_kind IN ('user','mcp','agent','rule','system')
					THEN od.actor_kind ELSE 'system' END,
				CASE WHEN od.actor_kind IN ('user','mcp','agent','rule','system')
					THEN od.actor_id ELSE NULL END,
				CASE WHEN od.ses_message_id IS NOT NULL AND TRIM(od.ses_message_id) <> ''
					AND od.sent_at IS NOT NULL
					AND ((od.source_draft_id IS NULL AND od.source_draft_version IS NULL)
						OR (od.source_draft_id IS NOT NULL AND od.source_draft_version >= 1))
					THEN 'pending' ELSE 'parked' END,
				CASE WHEN od.ses_message_id IS NOT NULL AND TRIM(od.ses_message_id) <> ''
					AND od.sent_at IS NOT NULL THEN od.updated_at ELSE NULL END,
				CASE WHEN od.ses_message_id IS NULL OR TRIM(od.ses_message_id) = ''
					OR od.sent_at IS NULL THEN 'outbound_repair_evidence_insufficient'
					ELSE NULL END,
				od.created_at, od.updated_at
			FROM outbound_deliveries od
			JOIN emails e ON e.id = od.email_id
			WHERE od.status IN ('sent', 'bounced')
				AND (e.folder_id = 'outbox' OR EXISTS (
					SELECT 1 FROM emails d
					WHERE d.id = od.source_draft_id AND d.folder_id = 'draft'
						AND d.draft_version = od.source_draft_version
				));
		`),
	},
	{
		name: "40_add_cleanup_parking",
		classify: (sql) => {
			const columns = tableColumns(sql, "r2_deletion_outbox");
			if (columns.has("parked_at") && columns.has("recovery_ref")) return "satisfied";
			if (!columns.has("parked_at") && !columns.has("recovery_ref")) return "apply";
			return "invalid";
		},
		sql: txn(`
			ALTER TABLE r2_deletion_outbox ADD COLUMN parked_at TEXT;
			ALTER TABLE r2_deletion_outbox ADD COLUMN recovery_ref TEXT;
			CREATE INDEX idx_r2_deletion_outbox_parked
				ON r2_deletion_outbox(parked_at, recovery_ref);
		`),
	},
	{
		name: "41_add_exact_import_source_identity",
		classify: (sql) => {
			if (!hasTable(sql, "import_source_identities")) return "apply";
			const columns = tableColumns(sql, "import_source_identities");
			return columns.has("email_id") &&
				columns.has("raw_sha256") &&
				columns.has("created_at") &&
				tableColumns(sql, "import_generation_claims").has("identity_source") &&
				tableColumns(sql, "import_generation_claims").has("legacy_id") &&
				tableColumns(sql, "import_generation_claims").has("raw_sha256")
				? "satisfied"
				: "invalid";
		},
		sql: txn(`
			CREATE TABLE import_source_identities (
				email_id TEXT PRIMARY KEY,
				raw_sha256 TEXT NOT NULL CHECK(
					length(raw_sha256) = 64
					AND raw_sha256 NOT GLOB '*[^0-9a-f]*'
				),
				created_at INTEGER NOT NULL
			);
			ALTER TABLE import_generation_claims ADD COLUMN legacy_id TEXT;
			ALTER TABLE import_generation_claims ADD COLUMN identity_source TEXT
				CHECK(identity_source IS NULL OR identity_source IN ('message-id', 'raw-sha256'));
			ALTER TABLE import_generation_claims ADD COLUMN raw_sha256 TEXT CHECK(
				raw_sha256 IS NULL OR (
					length(raw_sha256) = 64
					AND raw_sha256 NOT GLOB '*[^0-9a-f]*'
				)
			);
		`),
	},
		{
			name: "42_add_exact_inbound_deletion_authority",
		classify: (sql) => {
			if (!hasTable(sql, "inbound_delivery_authorities")) return "apply";
			const columns = tableColumns(sql, "inbound_delivery_authorities");
			return [
				"id", "schema_version", "raw_key", "mailbox_id", "raw_size",
				"raw_sha256", "archived_at", "archive_etag", "archive_version",
				"generation", "state", "deleted_at",
			].every((column) => columns.has(column))
				? "satisfied"
				: "invalid";
		},
		sql: txn(`
			CREATE TABLE inbound_delivery_authorities (
				id TEXT PRIMARY KEY,
				schema_version INTEGER NOT NULL CHECK(schema_version = 1),
				raw_key TEXT NOT NULL,
				mailbox_id TEXT NOT NULL,
				raw_size INTEGER NOT NULL CHECK(raw_size > 0 AND raw_size <= 26214400),
				raw_sha256 TEXT NOT NULL CHECK(
					length(raw_sha256) = 64
					AND raw_sha256 NOT GLOB '*[^0-9a-f]*'
				),
				archived_at TEXT NOT NULL,
				archive_etag TEXT NOT NULL,
				archive_version TEXT NOT NULL,
				generation INTEGER NOT NULL DEFAULT 1 CHECK(generation >= 1),
				state TEXT NOT NULL CHECK(state IN ('projected', 'deleted')),
				deleted_at TEXT,
				CHECK(
					(state = 'projected' AND deleted_at IS NULL)
					OR (state = 'deleted' AND deleted_at IS NOT NULL)
				)
			);
			`),
		},
		{
			name: "43_add_direct_inbound_delivery_authority",
			classify: (sql) => {
				if (!hasTable(sql, "direct_inbound_delivery_authorities")) return "apply";
				const columns = tableColumns(sql, "direct_inbound_delivery_authorities");
				return [
					"id", "schema_version", "mailbox_id", "raw_size", "raw_sha256",
					"received_at", "generation", "state", "deleted_at",
				].every((column) => columns.has(column))
					? "satisfied"
					: "invalid";
			},
			sql: txn(`
				CREATE TABLE direct_inbound_delivery_authorities (
					id TEXT PRIMARY KEY,
					schema_version INTEGER NOT NULL CHECK(schema_version = 1),
					mailbox_id TEXT NOT NULL,
					raw_size INTEGER NOT NULL CHECK(raw_size > 0 AND raw_size <= 26214400),
					raw_sha256 TEXT NOT NULL CHECK(
						length(raw_sha256) = 64
						AND raw_sha256 NOT GLOB '*[^0-9a-f]*'
					),
					received_at TEXT NOT NULL,
					generation INTEGER NOT NULL DEFAULT 1 CHECK(generation >= 1),
					state TEXT NOT NULL CHECK(state IN ('projected', 'deleted')),
					deleted_at TEXT,
					CHECK(
						(state = 'projected' AND deleted_at IS NULL)
						OR (state = 'deleted' AND deleted_at IS NOT NULL)
					)
				);
			`),
		},
];
