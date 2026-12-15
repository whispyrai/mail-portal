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
	uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { sql } from "drizzle-orm";
import { emails } from "./schema-mail.ts";

/* Outbound delivery and push notifications. */

export const pushSubscriptions = sqliteTable(
  "push_subscriptions",
  {
    id: text("id").primaryKey(),
    user_id: text("user_id"),
    endpoint: text("endpoint").notNull().unique(),
    p256dh: text("p256dh").notNull(),
    auth: text("auth").notNull(),
    user_agent: text("user_agent"),
    device_label: text("device_label"),
    created_at: text("created_at")
      .notNull()
      .default(sql`(datetime('now'))`),
    last_seen_at: text("last_seen_at")
      .notNull()
      .default(sql`(datetime('now'))`),
    generation: integer("generation").notNull().default(1),
    last_push_attempt_at: text("last_push_attempt_at"),
    last_push_accepted_at: text("last_push_accepted_at"),
    last_push_failure_at: text("last_push_failure_at"),
    last_push_failure_reason: text("last_push_failure_reason"),
    consecutive_push_failures: integer("consecutive_push_failures")
      .notNull()
      .default(0),
  },
  (table) => [index("idx_push_subscriptions_user_id").on(table.user_id)],
);

export const outboundDeliveries = sqliteTable(
	"outbound_deliveries",
	{
		id: text("id").primaryKey(),
		email_id: text("email_id")
			.notNull()
			.references(() => emails.id, { onDelete: "restrict" }),
		source_draft_id: text("source_draft_id"),
		source_draft_version: integer("source_draft_version"),
		idempotency_key: text("idempotency_key").notNull(),
		command_fingerprint: text("command_fingerprint"),
		kind: text("kind").notNull(),
		source: text("source").notNull(),
		actor_kind: text("actor_kind").notNull(),
		actor_id: text("actor_id"),
		status: text("status").notNull(),
		available_at: text("available_at").notNull(),
		undo_until: text("undo_until").notNull(),
		scheduled_for: text("scheduled_for"),
		next_attempt_at: text("next_attempt_at"),
		attempt_count: integer("attempt_count").notNull().default(0),
		max_attempts: integer("max_attempts").notNull().default(4),
		preflight_deferral_count: integer("preflight_deferral_count")
			.notNull()
			.default(0),
		cancellation_recovery_attempt_count: integer(
			"cancellation_recovery_attempt_count",
		)
			.notNull()
			.default(0),
		retry_origin_status: text("retry_origin_status"),
		dispatch_phase: text("dispatch_phase"),
		active_attempt_id: text("active_attempt_id"),
		lease_token: text("lease_token"),
		lease_expires_at: text("lease_expires_at"),
		ses_message_id: text("ses_message_id"),
		last_error_code: text("last_error_code"),
		last_error_message: text("last_error_message"),
		created_at: text("created_at").notNull(),
		updated_at: text("updated_at").notNull(),
		sent_at: text("sent_at"),
		failed_at: text("failed_at"),
		unknown_at: text("unknown_at"),
		cancelled_at: text("cancelled_at"),
		accepted_attempt_count: integer("accepted_attempt_count")
			.notNull()
			.default(0),
		duplicate_acceptance_at: text("duplicate_acceptance_at"),
	},
	(table) => [
		uniqueIndex("idx_outbound_deliveries_email_id").on(table.email_id),
		uniqueIndex("idx_outbound_deliveries_idempotency_key").on(
			table.idempotency_key,
		),
		index("idx_outbound_deliveries_status_available").on(
			table.status,
			table.available_at,
		),
		index("idx_outbound_deliveries_status_next_attempt").on(
			table.status,
			table.next_attempt_at,
		),
		index("idx_outbound_deliveries_source_draft").on(
			table.source_draft_id,
		),
		index("idx_outbound_deliveries_scheduled_for").on(
			table.scheduled_for,
		),
		index("idx_outbound_deliveries_status_lease").on(
			table.status,
			table.lease_expires_at,
		),
		index("idx_outbound_deliveries_ses_message_id").on(
			table.ses_message_id,
		),
	],
);

export const outboundDeliveryAttempts = sqliteTable(
	"outbound_delivery_attempts",
	{
		id: text("id").primaryKey(),
		delivery_id: text("delivery_id")
			.notNull()
			.references(() => outboundDeliveries.id, { onDelete: "cascade" }),
		attempt_number: integer("attempt_number").notNull(),
		status: text("status").notNull(),
		lease_token: text("lease_token").notNull(),
		started_at: text("started_at").notNull(),
		finished_at: text("finished_at"),
		ses_message_id: text("ses_message_id"),
		http_status: integer("http_status"),
		error_code: text("error_code"),
		error_message: text("error_message"),
		provider_state: text("provider_state").notNull().default("none"),
		provider_event_at: text("provider_event_at"),
		provider_event_id: text("provider_event_id"),
	},
	(table) => [
		uniqueIndex("idx_outbound_attempts_delivery_number").on(
			table.delivery_id,
			table.attempt_number,
		),
		index("idx_outbound_attempts_delivery").on(
			table.delivery_id,
			table.attempt_number,
		),
	],
);

export const outboundProviderEvents = sqliteTable(
	"outbound_provider_events",
	{
		id: text("id").primaryKey(),
		attempt_id: text("attempt_id")
			.notNull()
			.references(() => outboundDeliveryAttempts.id, { onDelete: "cascade" }),
		ses_message_id: text("ses_message_id").notNull(),
		event_class: text("event_class").notNull(),
		recipient_hashes_json: text("recipient_hashes_json").notNull().default("[]"),
		occurred_at: text("occurred_at").notNull(),
		received_at: text("received_at").notNull(),
	},
	(table) => [
		index("idx_outbound_provider_events_attempt").on(
			table.attempt_id,
			table.occurred_at,
			table.id,
		),
	],
);

export const outboundAcceptanceRecovery = sqliteTable(
	"outbound_acceptance_recovery",
	{
		delivery_id: text("delivery_id")
			.primaryKey()
			.references(() => outboundDeliveries.id, { onDelete: "cascade" }),
		email_id: text("email_id").notNull(),
		attempt_id: text("attempt_id"),
		ses_message_id: text("ses_message_id"),
		accepted_at: text("accepted_at"),
		source_draft_id: text("source_draft_id"),
		source_draft_version: integer("source_draft_version"),
		actor_kind: text("actor_kind").notNull(),
		actor_id: text("actor_id"),
		state: text("state", {
			enum: ["pending", "retrying", "parked", "completed"],
		}).notNull(),
		generation: integer("generation").notNull().default(0),
		attempt_count: integer("attempt_count").notNull().default(0),
		next_attempt_at: text("next_attempt_at"),
		message_projected_at: text("message_projected_at"),
		draft_consumed_at: text("draft_consumed_at"),
		last_error_code: text("last_error_code"),
		created_at: text("created_at").notNull(),
		updated_at: text("updated_at").notNull(),
		completed_at: text("completed_at"),
	},
	(table) => [
		index("idx_outbound_acceptance_recovery_due").on(
			table.state,
			table.next_attempt_at,
			table.delivery_id,
		),
		check(
			"outbound_acceptance_recovery_attempts_nonnegative",
			sql`${table.attempt_count} >= 0`,
		),
		check(
			"outbound_acceptance_recovery_generation_nonnegative",
			sql`${table.generation} >= 0`,
		),
		check(
			"outbound_acceptance_recovery_source_pair",
			sql`(${table.source_draft_id} IS NULL AND ${table.source_draft_version} IS NULL) OR (${table.source_draft_id} IS NOT NULL AND ${table.source_draft_version} >= 1)`,
		),
	],
);

export const pushNotifications = sqliteTable(
	"push_notifications",
	{
		id: text("id").primaryKey(),
		email_id: text("email_id").notNull().unique()
			.references(() => emails.id, { onDelete: "cascade" }),
		mailbox_id: text("mailbox_id").notNull(),
		payload_json: text("payload_json").notNull(),
		state: text("state", { enum: ["pending", "completed", "no_targets", "expired"] }).notNull(),
		target_count: integer("target_count").notNull(),
		created_at: text("created_at").notNull(),
		expires_at: text("expires_at").notNull(),
		completed_at: text("completed_at"),
	},
	(table) => [
		check(
			"push_notifications_state_closed",
			sql`${table.state} IN ('pending', 'completed', 'no_targets', 'expired')`,
		),
		check("push_notifications_target_count_nonnegative", sql`${table.target_count} >= 0`),
		index("idx_push_notifications_state_expiry").on(table.state, table.expires_at),
		index("idx_push_notifications_retention").on(table.state, table.completed_at, table.created_at),
	],
);

export const pushNotificationDeliveries = sqliteTable(
	"push_notification_deliveries",
	{
		notification_id: text("notification_id").notNull()
			.references(() => pushNotifications.id, { onDelete: "cascade" }),
		subscription_id: text("subscription_id").notNull(),
		target_user_id: text("target_user_id").notNull(),
		status: text("status", { enum: ["pending", "sending", "retrying", "accepted", "terminal"] }).notNull(),
		attempt_count: integer("attempt_count").notNull().default(0),
		next_attempt_at: text("next_attempt_at").notNull(),
		lease_token: text("lease_token"),
		lease_expires_at: text("lease_expires_at"),
		attempted_subscription_generation: integer("attempted_subscription_generation"),
		last_reason: text("last_reason"),
		last_http_status: integer("last_http_status"),
		created_at: text("created_at").notNull(),
		updated_at: text("updated_at").notNull(),
		accepted_at: text("accepted_at"),
		terminal_at: text("terminal_at"),
	},
	(table) => [
		primaryKey({ columns: [table.notification_id, table.subscription_id] }),
		check(
			"push_notification_deliveries_status_closed",
			sql`${table.status} IN ('pending', 'sending', 'retrying', 'accepted', 'terminal')`,
		),
		check("push_notification_deliveries_attempt_count_nonnegative", sql`${table.attempt_count} >= 0`),
		index("idx_push_deliveries_due").on(table.status, table.next_attempt_at, table.notification_id, table.subscription_id),
		index("idx_push_deliveries_actor_health").on(
			table.target_user_id,
			sql`${table.updated_at} DESC`,
			table.notification_id,
		),
	],
);
