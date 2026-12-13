// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import {
	check,
	index,
	integer,
	primaryKey,
	sqliteTable,
	text,
} from "drizzle-orm/sqlite-core";
import { sql } from "drizzle-orm";

/* Mail, drafts, attachments, recipients, people and the change feed. */

export const folders = sqliteTable("folders", {
	id: text("id").primaryKey(),
	name: text("name").notNull().unique(),
	is_deletable: integer("is_deletable").notNull().default(1),
});

export const emails = sqliteTable("emails", {
	id: text("id").primaryKey(),
	folder_id: text("folder_id")
		.notNull()
		.references(() => folders.id, { onDelete: "cascade" }),
	subject: text("subject"),
	sender: text("sender"),
	recipient: text("recipient"),
	cc: text("cc"),
	bcc: text("bcc"),
	date: text("date"),
	read: integer("read").default(0),
	body: text("body"),
	in_reply_to: text("in_reply_to"),
	email_references: text("email_references"),
	thread_id: text("thread_id"),
	message_id: text("message_id"),
	raw_headers: text("raw_headers"),
	classification: text("classification"),
	sender_name: text("sender_name"),
	recipient_memory_origin: text("recipient_memory_origin", {
		enum: ["live_inbound", "accepted_outbound", "admin_import"],
	}),
	draft_version: integer("draft_version").notNull().default(1),
	draft_create_key: text("draft_create_key"),
	draft_create_fingerprint: text("draft_create_fingerprint"),
	category: text("category", { enum: ["people", "updates"] }).notNull().default("people"),
});

export const draftCreateOperations = sqliteTable(
	"draft_create_operations",
	{
		create_key: text("create_key").primaryKey(),
		fingerprint: text("fingerprint").notNull(),
		draft_id: text("draft_id").notNull(),
		draft_version: integer("draft_version").notNull(),
		state: text("state", {
			enum: ["active", "discarded", "consumed", "deleted", "unavailable"],
		}).notNull(),
		updated_at: text("updated_at").notNull(),
	},
	(table) => [
		index("idx_draft_create_operations_draft_id").on(table.draft_id),
	],
);

export const draftUpdateOperations = sqliteTable(
	"draft_update_operations",
	{
		update_key: text("update_key").primaryKey(),
		fingerprint: text("fingerprint").notNull(),
		draft_id: text("draft_id").notNull(),
		previous_version: integer("previous_version").notNull(),
		result_version: integer("result_version").notNull(),
		committed_at: text("committed_at").notNull(),
	},
	(table) => [
		check(
			"draft_update_operations_previous_version_check",
			sql`${table.previous_version} >= 1`,
		),
		check(
			"draft_update_operations_result_version_check",
			sql`${table.result_version} = ${table.previous_version} + 1`,
		),
		index("idx_draft_update_operations_result").on(
			table.draft_id,
			table.result_version,
		),
	],
);

export const draftSaveOperations = sqliteTable(
	"draft_save_operations",
	{
		save_key: text("save_key").primaryKey(),
		fingerprint: text("fingerprint").notNull(),
		draft_id: text("draft_id").notNull(),
		expected_version: integer("expected_version").notNull(),
		state: text("state", {
			enum: ["claimed", "committed", "aborted"],
		}).notNull(),
		destination_keys: text("destination_keys").notNull().default("[]"),
		committed_version: integer("committed_version"),
		claim_expires_at: integer("claim_expires_at").notNull(),
		claim_token: text("claim_token"),
		updated_at: text("updated_at").notNull(),
	},
	(table) => [
		index("idx_draft_save_operations_revision").on(
			table.draft_id,
			table.expected_version,
			table.state,
		),
		index("idx_draft_save_operations_retention")
			.on(table.updated_at, table.save_key)
			.where(sql`${table.state} IN ('committed', 'aborted')`),
		index("idx_draft_save_operations_expiry")
			.on(table.state, table.claim_expires_at, table.save_key),
	],
);

export const draftSaveCleanupIntents = sqliteTable(
	"draft_save_cleanup_intents",
	{
		claim_token: text("claim_token").primaryKey(),
		draft_id: text("draft_id").notNull(),
		destination_keys: text("destination_keys").notNull(),
		next_attempt_at: integer("next_attempt_at").notNull(),
			verify_until: integer("verify_until").notNull(),
			attempts: integer("attempts").notNull().default(0),
			state: text("state", { enum: ["pending", "parked"] })
				.notNull()
				.default("pending"),
			generation: integer("generation").notNull().default(0),
			last_error_code: text("last_error_code"),
			parked_at: integer("parked_at"),
			updated_at: text("updated_at").notNull(),
		},
		(table) => [
			index("idx_draft_save_cleanup_due").on(
				table.state,
				table.next_attempt_at,
			table.claim_token,
		),
	],
);

export const recipientInteractions = sqliteTable(
	"recipient_interactions",
	{
		source_email_id: text("source_email_id")
			.notNull()
			.references(() => emails.id, { onDelete: "cascade" }),
		address: text("address").notNull(),
		direction: text("direction", { enum: ["sent", "received"] }).notNull(),
		occurred_at: text("occurred_at").notNull(),
	},
	(table) => [
		primaryKey({
			columns: [table.source_email_id, table.address, table.direction],
		}),
		index("idx_recipient_interactions_address").on(
			table.address,
			table.direction,
			table.occurred_at,
		),
		index("idx_recipient_interactions_occurred").on(
			table.occurred_at,
			table.address,
		),
	],
);

export const recipientInteractionMeta = sqliteTable("recipient_interaction_meta", {
	key: text("key").primaryKey(),
	value: text("value").notNull(),
});

export const attachments = sqliteTable(
	"attachments",
	{
		id: text("id").primaryKey(),
		email_id: text("email_id")
			.notNull()
			.references(() => emails.id, { onDelete: "cascade" }),
		filename: text("filename").notNull(),
		mimetype: text("mimetype").notNull(),
		size: integer("size").notNull(),
		content_id: text("content_id"),
		disposition: text("disposition"),
		r2_key: text("r2_key"),
	},
	(table) => [index("idx_attachments_email_id_id").on(table.email_id, table.id)],
);

export const emailDeletionTombstones = sqliteTable("email_deletion_tombstones", {
	id: text("id").primaryKey(),
	deleted_at: text("deleted_at").notNull().default(sql`(datetime('now'))`),
});

export const activityEvents = sqliteTable("activity_events", {
  id: text("id").primaryKey(),
  actor_kind: text("actor_kind").notNull(),
  actor_id: text("actor_id"),
  action: text("action").notNull(),
  entity_type: text("entity_type").notNull(),
  entity_id: text("entity_id").notNull(),
  metadata_json: text("metadata_json"),
  occurred_at: text("occurred_at").notNull(),
});

export const mailboxChanges = sqliteTable("mailbox_changes", {
  sequence: integer("sequence").primaryKey({ autoIncrement: true }),
  schema_version: integer("schema_version").notNull(),
  committed_at: text("committed_at").notNull(),
  resource: text("resource", {
    enum: [
      "message",
      "attachment",
      "folder",
      "label",
      "message_label",
      "delivery",
      "delivery_attempt",
      "automation_rule",
      "automation_run",
    ],
  }).notNull(),
  entity_id: text("entity_id").notNull(),
  parent_id: text("parent_id"),
  operation: text("operation", {
    enum: ["created", "updated", "deleted"],
  }).notNull(),
});

export const mailPeople = sqliteTable(
	"mail_people",
	{
		id: text("id").primaryKey(),
		address: text("address").notNull().unique(),
		domain: text("domain").notNull(),
		created_at: text("created_at").notNull(),
	},
	(table) => [index("idx_mail_people_domain_address").on(table.domain, table.address)],
);

export const mailMessageParticipants = sqliteTable(
	"mail_message_participants",
	{
		source_email_id: text("source_email_id")
			.notNull()
			.references(() => emails.id, { onDelete: "cascade" }),
		person_id: text("person_id")
			.notNull()
			.references(() => mailPeople.id, { onDelete: "cascade" }),
		role: text("role", { enum: ["from", "to", "cc", "bcc"] }).notNull(),
		direction: text("direction", { enum: ["sent", "received"] }).notNull(),
		occurred_at: text("occurred_at").notNull(),
		conversation_id: text("conversation_id").notNull(),
		origin: text("origin", {
			enum: ["live_inbound", "accepted_outbound", "admin_import"],
		}).notNull(),
		observed_name: text("observed_name"),
	},
	(table) => [
		primaryKey({ columns: [table.source_email_id, table.person_id, table.role] }),
		index("idx_mail_participants_person_time").on(
			table.person_id,
			table.occurred_at,
			table.source_email_id,
		),
		index("idx_mail_participants_conversation_person").on(
			table.conversation_id,
			table.person_id,
			table.occurred_at,
		),
	],
);

export const peopleProjectionState = sqliteTable("people_projection_state", {
	id: integer("id").primaryKey(),
	schema_version: integer("schema_version").notNull(),
	status: text("status", { enum: ["building", "ready", "failed"] }).notNull(),
	baseline_change_sequence: integer("baseline_change_sequence").notNull(),
	applied_change_sequence: integer("applied_change_sequence").notNull(),
	backfill_date: text("backfill_date"),
	backfill_message_id: text("backfill_message_id"),
	processed_messages: integer("processed_messages").notNull(),
	started_at: text("started_at").notNull(),
	completed_at: text("completed_at"),
	last_error: text("last_error"),
});
