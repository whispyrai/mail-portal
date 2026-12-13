// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import { classifyMessage } from "../lib/classify-message.ts";
import { messageUnderstandingMigrations } from "./migrations-message-understanding.ts";
import { sesProviderMessageId } from "../lib/thread-reference.ts";
import { foldArabicSql } from "../../shared/arabic-search.ts";
import { oneListMigrations } from "./migrations-one-list.ts";
import { operationMigrations } from "./migrations-operations.ts";
import { preparedReplyMigrations } from "./migrations-prepared-replies.ts";
import { conversationStateMigrations } from "./migrations-conversation-state.ts";
import { conversationListMigrations } from "./migrations-conversation-lists.ts";

const latestForTriage = (conversation: string) => `SELECT e.id FROM emails e
	WHERE COALESCE(e.thread_id, e.id) = +${conversation}
		AND e.folder_id NOT IN ('draft', 'outbox', 'trash', 'spam', 'suspicious', '_cancelled_outbound')
	ORDER BY e.date DESC, e.id DESC LIMIT 1`;

const reconcileTriage = (conversation: string) => `
	UPDATE conversations SET
		ai_label_email_id = (${latestForTriage(conversation)}),
		ai_label = (
			SELECT CASE
				WHEN e.category = 'updates' THEN NULL
				WHEN e.folder_id = 'sent' THEN 'waiting'
				WHEN e.recipient_memory_origin = 'live_inbound' THEN NULL
				ELSE ${HISTORICAL_PEOPLE_LABEL_SQL("e")}
			END FROM emails e WHERE e.id = (${latestForTriage(conversation)})
		)
	WHERE id = ${conversation} AND ai_label_email_id IS NOT (${latestForTriage(conversation)});
`;

export interface Migration {
	name: string;
	sql: string;
	after?(sql: SqlStorage): void;
	classify?: (sql: SqlStorage) => "apply" | "satisfied" | "superseded" | "invalid";
}

function tableColumns(sql: SqlStorage, table: string): Set<string> {
	return new Set(
		[...sql.exec(`PRAGMA table_info(${table})`)].map((row) => String(row.name)),
	);
}

function hasTable(sql: SqlStorage, table: string): boolean {
	return [
		...sql.exec(
			"SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
			table,
		),
	].length > 0;
}

function tablesPresent(sql: SqlStorage, tables: readonly string[]): boolean {
	return tables.every((table) => hasTable(sql, table));
}

/**
 * Minimal migration runner that replaces workers-qb's DOQB.migrations().apply().
 *
 * Uses the `d1_migrations` tracking table for backward compatibility with
 * existing deployments that were managed by workers-qb. New deployments
 * create the same table so the schema is consistent either way.
 */
export function applyMigrations(
	sql: SqlStorage,
	migrations: Migration[],
	storage?: DurableObjectStorage,
): void {
	sql.exec(`CREATE TABLE IF NOT EXISTS d1_migrations (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		name TEXT NOT NULL UNIQUE,
		applied_at TEXT NOT NULL DEFAULT (datetime('now'))
	)`);

	for (const migration of migrations) {
		// Strip any existing BEGIN/COMMIT wrapper from the migration SQL.
		// Cloudflare's DO runtime forbids SQL-level transactions -- must use
		// the JS storage.transactionSync() API instead.
		let migrationSql = migration.sql.trim();
		migrationSql = migrationSql.replace(/^\s*BEGIN\s+TRANSACTION\s*;?\s*/i, "");
		migrationSql = migrationSql.replace(/\s*COMMIT\s*;?\s*$/i, "");

		const escapedName = migration.name.replace(/'/g, "''");
		const run = () => {
			const applied = [
				...sql.exec(
					`SELECT 1 FROM d1_migrations WHERE name = ?`,
					migration.name,
				),
			];
			if (applied.length > 0) return;
			const classification = migration.classify?.(sql) ?? "apply";
			if (classification === "invalid") {
				throw new Error(`Migration ${migration.name} found an unrecognized partial schema`);
			}
			if (classification === "apply") {
				sql.exec(migrationSql);
				migration.after?.(sql);
			}
			sql.exec(
				`INSERT INTO d1_migrations (name) VALUES ('${escapedName}')`,
			);
		};

		if (storage) {
			// Preferred: atomic transaction via the DO JS API
			storage.transactionSync(run);
		} else {
			// Fallback: run without explicit transaction (each exec is auto-committed)
			run();
		}
	}
}

interface DurableObjectStorage {
	transactionSync: <T>(closure: () => T) => T;
}

/**
 * Wrap SQL in a transaction so multi-statement migrations are atomic.
 *
 * Without this, a migration like `1_initial_setup` (CREATE + INSERT +
 * CREATE + CREATE) could fail mid-way and leave the database in an
 * inconsistent state that the runner considers "applied" but is
 * actually broken.  SQLite transactions guarantee all-or-nothing.
 *
 * Single-statement migrations don't strictly need it but wrapping
 * uniformly costs nothing and avoids accidental omissions.
 */
function txn(sql: string): string {
	const trimmed = sql.trim();
	// Don't double-wrap if someone already added BEGIN/COMMIT
	if (/^\s*BEGIN\b/i.test(trimmed)) return trimmed;
	return `BEGIN TRANSACTION;\n${trimmed}\nCOMMIT;`;
}

const CONVERSATION_KEY = "COALESCE(thread_id, id)";

/** Headers and senders that mark machine mail (newsletters, notifications, receipts, auto-replies). */
const UPDATES_SIGNAL_SQL = (row: string) => `(
	${row}.recipient_memory_origin IN ('live_inbound', 'admin_import') AND (
		instr(lower(COALESCE(${row}.raw_headers, '')), '"key":"list-unsubscribe"') > 0
		OR instr(lower(COALESCE(${row}.raw_headers, '')), '"key":"list-id"') > 0
		OR instr(lower(COALESCE(${row}.raw_headers, '')), '"key":"precedence","value":"bulk"') > 0
		OR instr(lower(COALESCE(${row}.raw_headers, '')), '"key":"precedence","value":"list"') > 0
		OR instr(lower(COALESCE(${row}.raw_headers, '')), '"key":"precedence","value":"junk"') > 0
		OR instr(lower(COALESCE(${row}.raw_headers, '')), '"key":"auto-submitted","value":"auto-') > 0
		OR lower(COALESCE(${row}.sender, '')) GLOB '*no-reply*'
		OR lower(COALESCE(${row}.sender, '')) GLOB '*noreply*'
		OR lower(COALESCE(${row}.sender, '')) GLOB '*donotreply*'
		OR lower(COALESCE(${row}.sender, '')) GLOB '*do-not-reply*'
		OR lower(COALESCE(${row}.sender, '')) GLOB 'notification*@*'
		OR lower(COALESCE(${row}.sender, '')) GLOB 'notify*@*'
		OR lower(COALESCE(${row}.sender, '')) GLOB 'newsletter*@*'
		OR lower(COALESCE(${row}.sender, '')) GLOB 'alert*@*'
		OR lower(COALESCE(${row}.sender, '')) GLOB 'mailer-daemon@*'
		OR lower(COALESCE(${row}.sender, '')) GLOB 'postmaster@*'
		OR lower(COALESCE(${row}.sender, '')) GLOB 'bounce*@*'
		OR substr(lower(COALESCE(${row}.sender, '')), instr(COALESCE(${row}.sender, ''), '@') + 1) IN (
			'facebookmail.com', 'linkedin.com', 'github.com', 'slack.com', 'notion.so',
			'stripe.com', 'paypal.com', 'mailchimp.com', 'intercom-mail.com', 'hubspot.com',
			'canva.com', 'figma.com', 'atlassian.net', 'trello.com', 'zoom.us', 'calendly.com',
			'accounts.google.com', 'shopify.com', 'medium.com', 'substack.com', 'x.com', 'twitter.com',
			'instagram.com', 'tiktok.com', 'uber.com', 'amazon.com', 'aws.amazon.com'
		)
	)
)`;

const AUTOMATED_MAIL_SQL = (row: string) => {
	const sender = `lower(COALESCE(${row}.sender, ''))`;
	const subject = `lower(COALESCE(${row}.subject, ''))`;
	return `(${row}.folder_id NOT IN ('sent', 'draft', 'outbox', '_cancelled_outbound') AND (
		${UPDATES_SIGNAL_SQL(row)}
		OR ${sender} GLOB 'testflight*@*'
		OR ${sender} GLOB '*@testflight.apple.com'
		OR ${sender} GLOB 'notification*@*'
		OR ${sender} GLOB 'alerts*@*'
		OR ${sender} GLOB 'receipt*@*'
		OR ${sender} GLOB 'billing@*'
		OR ${sender} GLOB 'upcoming-invoice@*'
		OR ${sender} GLOB 'invoice+statements@*'
		OR ${sender} GLOB 'failed-payments@*'
		OR ${sender} GLOB '*@workos-mail.com'
		OR ${sender} GLOB '*@healthchecks.io'
		OR ${sender} GLOB '*@*.grafana.net'
		OR ${sender} GLOB '*@axiom.co'
		OR ${sender} GLOB '*@facebookmail.com'
		OR ${sender} GLOB '*@accounts.google.com'
		OR ${subject} GLOB 'automatic reply*'
		OR ${subject} GLOB 'out of office*'
		OR ${subject} GLOB 'out of the office*'
		OR ${subject} GLOB 'delivery status notification*'
		OR ${subject} GLOB 'mail delivery fail*'
		OR ${subject} GLOB 'undeliverable*'
		OR ${subject} GLOB 'receipt for*'
		OR ${subject} GLOB 'payment receipt*'
		OR ${subject} GLOB 'your * receipt*'
		OR ${subject} GLOB 'verification code*'
		OR ${subject} GLOB '*sign-in code*'
		OR ${subject} GLOB 'sign in to *'
		OR ${subject} GLOB 'log in to *'
		OR ${subject} GLOB 'verify your email address*'
		OR ${subject} GLOB '*one-time code*'
		OR ((${sender} GLOB '*@whispyrcrm.com' OR ${sender} GLOB '*@whispyrai.com') AND replace(${subject}, '’', char(39)) LIKE 'don''t forget%')
		OR (${subject} LIKE '%whatsapp%' AND (
			${subject} LIKE '%account%disable%' OR ${subject} LIKE '%review%account%' OR ${subject} LIKE '%policy%notice%'
		))
	))`;
};

const HISTORICAL_PEOPLE_LABEL_SQL = (row: string) => `CASE
	WHEN ${row}.category = 'updates' THEN NULL
	WHEN ${row}.folder_id = 'sent' THEN 'waiting'
	WHEN (COALESCE(${row}.subject, '') || ' ' || substr(COALESCE(${row}.body, ''), 1, 1500))
		GLOB '*[?؟]*' THEN 'needs_reply'
	WHEN lower(substr(COALESCE(${row}.body, ''), 1, 1500)) LIKE '%please confirm%'
		OR lower(substr(COALESCE(${row}.body, ''), 1, 1500)) LIKE '%let me know%'
		OR substr(COALESCE(${row}.body, ''), 1, 1500) LIKE '%ممكن%' THEN 'needs_reply'
	ELSE 'fyi' END`;

/**
 * Rebuild the list summary of one conversation from its messages. Every list
 * and count reads these two tables, so they are kept by triggers on every
 * write path (live, import, send, move, read, delete) instead of by callers.
 */
const RECOMPUTE_CONVERSATION_SQL = (key: string) => `
	DELETE FROM conversation_folders WHERE conversation_id = ${key};
	INSERT INTO conversation_folders (conversation_id, folder_id, latest_at, latest_email_id, message_count, unread_count, category)
		SELECT ${key}, folder_id, MAX(COALESCE(date, '')), id, COUNT(*), SUM(COALESCE(read, 0) = 0),
			(SELECT CASE WHEN SUM(category = 'people') > 0 THEN 'people' ELSE 'updates' END
			 FROM emails WHERE ${CONVERSATION_KEY} = ${key} AND folder_id <> '_cancelled_outbound')
		FROM emails WHERE ${CONVERSATION_KEY} = ${key} AND folder_id <> '_cancelled_outbound'
		GROUP BY folder_id;
	INSERT INTO conversations (id, message_count, unread_count, read_count, latest_at, latest_email_id, latest_folder_id, category)
		SELECT ${key}, COUNT(*), SUM(COALESCE(read, 0) = 0), SUM(COALESCE(read, 0) = 1), MAX(COALESCE(date, '')), id, folder_id,
			CASE WHEN SUM(category = 'people') > 0 THEN 'people' ELSE 'updates' END
		FROM emails WHERE ${CONVERSATION_KEY} = ${key} AND folder_id <> '_cancelled_outbound'
		HAVING COUNT(*) > 0
		ON CONFLICT(id) DO UPDATE SET
			message_count = excluded.message_count, unread_count = excluded.unread_count,
			read_count = excluded.read_count, latest_at = excluded.latest_at,
			latest_email_id = excluded.latest_email_id, latest_folder_id = excluded.latest_folder_id,
			category = excluded.category;
	DELETE FROM conversations WHERE id = ${key} AND NOT EXISTS (
		SELECT 1 FROM emails WHERE ${CONVERSATION_KEY} = ${key} AND folder_id <> '_cancelled_outbound'
	);`;

/** One message's search document, Arabic folded (shared/arabic-search.ts) so letter forms and the article never split a match. */
const SEARCH_COLUMNS_SQL = `d.doc, ${foldArabicSql("COALESCE(e.subject, '')")},
			${foldArabicSql("COALESCE(e.sender, '') || ' ' || COALESCE(e.sender_name, '')")},
			${foldArabicSql("COALESCE(e.recipient, '') || ' ' || COALESCE(e.cc, '') || ' ' || COALESCE(e.bcc, '')")},
			${foldArabicSql("COALESCE(e.body, '')")},
			${foldArabicSql("COALESCE((SELECT group_concat(filename, ' ') FROM attachments WHERE email_id = e.id), '')")}
		FROM email_search_docs d JOIN emails e ON e.id = d.email_id`;

/**
 * Re-index one message for search. A message's search document id orders by
 * its date (seconds << 24, plus the low rowid bits), so the newest matches
 * come straight off the index and a common word never sorts the mailbox.
 * Retired outbound copies are never indexed.
 */
const SEARCH_REINDEX_SQL = (id: string) => `
	DELETE FROM emails_fts WHERE rowid IN (SELECT doc FROM email_search_docs WHERE email_id = ${id});
	DELETE FROM email_search_docs WHERE email_id = ${id};
	INSERT OR IGNORE INTO email_search_docs (doc, email_id)
		SELECT (COALESCE(CAST(strftime('%s', e.date) AS INTEGER), 0) << 24) | (e.rowid & 16777215), e.id
		FROM emails e WHERE e.id = ${id} AND e.folder_id <> '_cancelled_outbound';
	INSERT INTO emails_fts (rowid, subject, sender, recipients, body, files)
		SELECT ${SEARCH_COLUMNS_SQL} WHERE d.email_id = ${id};`;

const SEARCH_TRIGGERS_SQL = `
	CREATE TRIGGER emails_search_insert AFTER INSERT ON emails BEGIN
		${SEARCH_REINDEX_SQL("NEW.id")}
	END;
	CREATE TRIGGER emails_search_update
	AFTER UPDATE OF subject, sender, sender_name, recipient, cc, bcc, body, date, folder_id ON emails BEGIN
		${SEARCH_REINDEX_SQL("NEW.id")}
	END;
	CREATE TRIGGER attachments_search_insert AFTER INSERT ON attachments BEGIN
		${SEARCH_REINDEX_SQL("NEW.email_id")}
	END;`;

export const mailboxMigrations: Migration[] = [
  {
    name: "1_initial_setup",
    sql: txn(`
            CREATE TABLE folders (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL UNIQUE,
                is_deletable INTEGER NOT NULL DEFAULT 1
            );

            INSERT INTO folders (id, name, is_deletable) VALUES
                ('inbox', 'Inbox', 0),
                ('sent', 'Sent', 0),
                ('trash', 'Trash', 0),
                ('archive', 'Archive', 0),
                ('spam', 'Spam', 0);

            CREATE TABLE emails (
                id TEXT PRIMARY KEY,
                folder_id TEXT NOT NULL,
                subject TEXT,
                sender TEXT,
                recipient TEXT,
                date TEXT,
                read INTEGER DEFAULT 0,
                starred INTEGER DEFAULT 0,
                body TEXT,
                FOREIGN KEY(folder_id) REFERENCES folders(id) ON DELETE CASCADE
            );

            CREATE TABLE attachments (
                id TEXT PRIMARY KEY,
                email_id TEXT NOT NULL,
                filename TEXT NOT NULL,
                mimetype TEXT NOT NULL,
                size INTEGER NOT NULL,
                content_id TEXT,
                disposition TEXT,
                FOREIGN KEY(email_id) REFERENCES emails(id) ON DELETE CASCADE
            );
        `),
  },
  {
    name: "2_add_email_threading",
    sql: txn(`
            ALTER TABLE emails ADD COLUMN in_reply_to TEXT;
            ALTER TABLE emails ADD COLUMN email_references TEXT;
            ALTER TABLE emails ADD COLUMN thread_id TEXT;

            CREATE INDEX idx_emails_thread_id ON emails(thread_id);
            CREATE INDEX idx_emails_in_reply_to ON emails(in_reply_to);
        `),
  },
  {
    name: "3_add_draft_folder",
    sql: txn(
      `INSERT INTO folders (id, name, is_deletable) VALUES ('draft', 'Drafts', 0);`,
    ),
  },
  {
    name: "4_add_message_id",
    sql: txn(`ALTER TABLE emails ADD COLUMN message_id TEXT;`),
  },
  {
    name: "5_add_raw_headers",
    sql: txn(`ALTER TABLE emails ADD COLUMN raw_headers TEXT;`),
  },
  {
    name: "6_mark_sent_emails_as_read",
    sql: txn(
      `UPDATE emails SET read = 1 WHERE folder_id = 'sent' AND read = 0;`,
    ),
  },
  {
    name: "7_add_cc_bcc",
    sql: txn(`
            ALTER TABLE emails ADD COLUMN cc TEXT;
            ALTER TABLE emails ADD COLUMN bcc TEXT;
        `),
  },
  {
    // No txn() wrapper: Cloudflare's DO runtime requires state.storage.transactionSync()
    // instead of SQL-level BEGIN TRANSACTION. These are idempotent CREATE INDEX IF NOT EXISTS
    // statements so they're safe to run without a transaction.
    name: "8_add_folder_date_indexes",
    sql: `
            CREATE INDEX IF NOT EXISTS idx_emails_folder_id ON emails(folder_id);
            CREATE INDEX IF NOT EXISTS idx_emails_date ON emails(date);
            CREATE INDEX IF NOT EXISTS idx_emails_folder_date ON emails(folder_id, date DESC);
        `,
  },
  {
    // Web Push per-device subscriptions for this mailbox (WISER-240). One row
    // per device: `endpoint` is the browser-minted capability URL (unique);
    // `id` is a stable client-facing handle for the device list + removal.
    // No txn() wrapper — a single idempotent CREATE ... IF NOT EXISTS (see
    // migration 8 for why DO runtime forbids SQL-level transactions).
    name: "9_add_push_subscriptions",
    sql: `
            CREATE TABLE IF NOT EXISTS push_subscriptions (
                id TEXT PRIMARY KEY,
                endpoint TEXT NOT NULL UNIQUE,
                p256dh TEXT NOT NULL,
                auth TEXT NOT NULL,
                user_agent TEXT,
                device_label TEXT,
                created_at TEXT NOT NULL DEFAULT (datetime('now')),
                last_seen_at TEXT NOT NULL DEFAULT (datetime('now'))
            );
		`,
  },
  {
    name: "10_add_safe_trash_and_activity_events",
    sql: txn(`
			ALTER TABLE emails ADD COLUMN previous_folder_id TEXT;
			ALTER TABLE emails ADD COLUMN trashed_at TEXT;

			CREATE TABLE activity_events (
				id TEXT PRIMARY KEY,
				actor_kind TEXT NOT NULL,
				actor_id TEXT,
				action TEXT NOT NULL,
				entity_type TEXT NOT NULL,
				entity_id TEXT NOT NULL,
				metadata_json TEXT,
				occurred_at TEXT NOT NULL
			);

			CREATE INDEX idx_activity_events_entity
				ON activity_events(entity_type, entity_id, occurred_at DESC);
			CREATE INDEX idx_activity_events_occurred_at
				ON activity_events(occurred_at DESC);
		`),
  },
  {
    name: "11_add_truthful_outbox_storage",
    sql: txn(`
			-- Preserve a user-created folder that already owns the reserved ID,
			-- including every message that references it.
			DROP TABLE IF EXISTS _outbox_folder_map;
			CREATE TABLE _outbox_folder_map (
				old_id TEXT PRIMARY KEY,
				new_id TEXT NOT NULL UNIQUE,
				new_name TEXT NOT NULL UNIQUE,
				is_deletable INTEGER NOT NULL
			);
			INSERT INTO _outbox_folder_map
				(old_id, new_id, new_name, is_deletable)
			SELECT id,
				'outbox_legacy_' || lower(hex(randomblob(8))),
				name || ' (Legacy ' || lower(hex(randomblob(8))) || ')',
				is_deletable
			FROM folders
			WHERE id = 'outbox';

			INSERT INTO folders (id, name, is_deletable)
			SELECT new_id, new_name, is_deletable
			FROM _outbox_folder_map;
			UPDATE emails
			SET folder_id = (
				SELECT new_id FROM _outbox_folder_map WHERE old_id = 'outbox'
			)
			WHERE folder_id = 'outbox';
			DELETE FROM folders WHERE id = 'outbox';

			-- Preserve a custom folder that already uses the reserved display name.
			UPDATE folders
			SET name = 'Outbox (Legacy ' || lower(hex(randomblob(8))) || ')'
			WHERE name = 'Outbox';

			INSERT INTO folders (id, name, is_deletable)
			VALUES ('outbox', 'Outbox', 0)
			ON CONFLICT(id) DO UPDATE SET
				name = excluded.name,
				is_deletable = 0;
			DROP TABLE _outbox_folder_map;

			ALTER TABLE emails
				ADD COLUMN draft_version INTEGER NOT NULL DEFAULT 1;

			CREATE TABLE outbound_deliveries (
				id TEXT PRIMARY KEY,
				email_id TEXT NOT NULL UNIQUE,
				source_draft_id TEXT,
				source_draft_version INTEGER,
				idempotency_key TEXT NOT NULL UNIQUE,
				kind TEXT NOT NULL,
				source TEXT NOT NULL,
				actor_kind TEXT NOT NULL,
				actor_id TEXT,
				status TEXT NOT NULL,
				available_at TEXT NOT NULL,
				undo_until TEXT NOT NULL,
				scheduled_for TEXT,
				next_attempt_at TEXT,
				attempt_count INTEGER NOT NULL DEFAULT 0,
				max_attempts INTEGER NOT NULL DEFAULT 4,
				lease_token TEXT,
				lease_expires_at TEXT,
				ses_message_id TEXT,
				last_error_code TEXT,
				last_error_message TEXT,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL,
				sent_at TEXT,
				failed_at TEXT,
				unknown_at TEXT,
				cancelled_at TEXT,
				FOREIGN KEY(email_id) REFERENCES emails(id) ON DELETE RESTRICT
			);

			CREATE TABLE outbound_delivery_attempts (
				id TEXT PRIMARY KEY,
				delivery_id TEXT NOT NULL,
				attempt_number INTEGER NOT NULL,
				status TEXT NOT NULL,
				lease_token TEXT NOT NULL,
				started_at TEXT NOT NULL,
				finished_at TEXT,
				ses_message_id TEXT,
				http_status INTEGER,
				error_code TEXT,
				error_message TEXT,
				FOREIGN KEY(delivery_id) REFERENCES outbound_deliveries(id) ON DELETE CASCADE,
				UNIQUE(delivery_id, attempt_number)
			);

			CREATE INDEX idx_outbound_deliveries_status_available
				ON outbound_deliveries(status, available_at);
			CREATE INDEX idx_outbound_deliveries_status_next_attempt
				ON outbound_deliveries(status, next_attempt_at);
			CREATE INDEX idx_outbound_deliveries_source_draft
				ON outbound_deliveries(source_draft_id);
			CREATE INDEX idx_outbound_deliveries_scheduled_for
				ON outbound_deliveries(scheduled_for);
			CREATE INDEX idx_outbound_deliveries_status_lease
				ON outbound_deliveries(status, lease_expires_at);
			CREATE INDEX idx_outbound_deliveries_ses_message_id
				ON outbound_deliveries(ses_message_id);
			CREATE INDEX idx_outbound_attempts_delivery
				ON outbound_delivery_attempts(delivery_id, attempt_number);
		`),
  },
  {
    name: "12_scope_push_subscriptions_to_users",
    sql: txn(`
			ALTER TABLE push_subscriptions ADD COLUMN user_id TEXT;
			-- Legacy endpoint capabilities have no trustworthy user identity. Drop
			-- them fail-closed; the authenticated client rebinds the browser's
			-- existing PushSubscription without prompting for permission again.
			DELETE FROM push_subscriptions WHERE user_id IS NULL;
			CREATE INDEX idx_push_subscriptions_user_id
				ON push_subscriptions(user_id);
		`),
  },
  {
    name: "13_index_truthful_outbox_runtime_queries",
    sql: txn(`
			CREATE INDEX IF NOT EXISTS idx_outbound_deliveries_status_lease
				ON outbound_deliveries(status, lease_expires_at);
			CREATE INDEX IF NOT EXISTS idx_outbound_deliveries_ses_message_id
				ON outbound_deliveries(ses_message_id);
		`),
  },
  {
    name: "14_add_retired_outbound_folder",
    sql: txn(`
			-- Preserve a user-created folder that already owns the reserved ID,
			-- including every message that references it.
			DROP TABLE IF EXISTS _retired_outbound_folder_map;
			CREATE TABLE _retired_outbound_folder_map (
				old_id TEXT PRIMARY KEY,
				new_id TEXT NOT NULL UNIQUE,
				new_name TEXT NOT NULL UNIQUE,
				is_deletable INTEGER NOT NULL
			);
			INSERT INTO _retired_outbound_folder_map
				(old_id, new_id, new_name, is_deletable)
			SELECT id,
				'_cancelled_outbound_legacy_' || lower(hex(randomblob(8))),
				name || ' (Legacy ' || lower(hex(randomblob(8))) || ')',
				is_deletable
			FROM folders
			WHERE id = '_cancelled_outbound';

			INSERT INTO folders (id, name, is_deletable)
			SELECT new_id, new_name, is_deletable
			FROM _retired_outbound_folder_map;
			UPDATE emails
			SET folder_id = (
				SELECT new_id FROM _retired_outbound_folder_map
				WHERE old_id = '_cancelled_outbound'
			)
			WHERE folder_id = '_cancelled_outbound';
			DELETE FROM folders WHERE id = '_cancelled_outbound';

			-- Preserve a custom folder that already uses the reserved display name.
			UPDATE folders
			SET name = 'Retired Outbound Snapshots (Legacy ' ||
				lower(hex(randomblob(8))) || ')'
			WHERE name = 'Retired Outbound Snapshots';

			INSERT INTO folders (id, name, is_deletable)
			VALUES ('_cancelled_outbound', 'Retired Outbound Snapshots', 0)
			ON CONFLICT(id) DO UPDATE SET
				name = excluded.name,
				is_deletable = 0;
			DROP TABLE _retired_outbound_folder_map;
		`),
  },
  {
    name: "15_add_mailbox_labels",
    sql: txn(`
			CREATE TABLE labels (
				id TEXT PRIMARY KEY,
				name TEXT NOT NULL,
				normalized_name TEXT NOT NULL UNIQUE,
				color TEXT NOT NULL CHECK (color IN (
					'gray', 'red', 'orange', 'yellow', 'green',
					'teal', 'blue', 'purple', 'pink'
				)),
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL
			);

			CREATE TABLE email_labels (
				email_id TEXT NOT NULL,
				label_id TEXT NOT NULL,
				created_at TEXT NOT NULL,
				PRIMARY KEY (email_id, label_id),
				FOREIGN KEY(email_id) REFERENCES emails(id) ON DELETE CASCADE,
				FOREIGN KEY(label_id) REFERENCES labels(id) ON DELETE CASCADE
			);

			CREATE INDEX idx_email_labels_label_id
				ON email_labels(label_id, email_id);
			CREATE INDEX idx_email_labels_email_id
				ON email_labels(email_id, label_id);
		`),
  },
  {
    name: "16_add_mailbox_snooze",
    sql: txn(`
			DROP TABLE IF EXISTS _snoozed_folder_map;
			CREATE TABLE _snoozed_folder_map (
				old_id TEXT PRIMARY KEY,
				new_id TEXT NOT NULL UNIQUE,
				new_name TEXT NOT NULL UNIQUE,
				is_deletable INTEGER NOT NULL
			);
			INSERT INTO _snoozed_folder_map
				(old_id, new_id, new_name, is_deletable)
			SELECT id,
				'snoozed_legacy_' || lower(hex(randomblob(8))),
				name || ' (Legacy ' || lower(hex(randomblob(8))) || ')',
				is_deletable
			FROM folders
			WHERE id = 'snoozed';

			INSERT INTO folders (id, name, is_deletable)
			SELECT new_id, new_name, is_deletable FROM _snoozed_folder_map;
			UPDATE emails
			SET folder_id = (
				SELECT new_id FROM _snoozed_folder_map WHERE old_id = 'snoozed'
			)
			WHERE folder_id = 'snoozed';
			UPDATE emails
			SET previous_folder_id = (
				SELECT new_id FROM _snoozed_folder_map WHERE old_id = 'snoozed'
			)
			WHERE previous_folder_id = 'snoozed';
			DELETE FROM folders WHERE id = 'snoozed';

			UPDATE folders
			SET name = 'Snoozed (Legacy ' || lower(hex(randomblob(8))) || ')'
			WHERE name = 'Snoozed';
			INSERT INTO folders (id, name, is_deletable)
			VALUES ('snoozed', 'Snoozed', 0)
			ON CONFLICT(id) DO UPDATE SET
				name = excluded.name,
				is_deletable = 0;
			DROP TABLE _snoozed_folder_map;

			ALTER TABLE emails ADD COLUMN snooze_source_folder_id TEXT;
			ALTER TABLE emails ADD COLUMN snoozed_until TEXT;
			CREATE INDEX idx_emails_snoozed_until
				ON emails(snoozed_until, id);

			CREATE TABLE snooze_reply_wake_queue (
				thread_id TEXT PRIMARY KEY,
				requested_at TEXT NOT NULL
			);
			CREATE INDEX idx_snooze_reply_wake_requested
				ON snooze_reply_wake_queue(requested_at, thread_id);
		`),
  },
  {
    name: "17_add_follow_up_reply_completion_queue",
    sql: txn(`
			CREATE TABLE follow_up_reply_completion_queue (
				inbound_message_id TEXT PRIMARY KEY,
				mailbox_address TEXT NOT NULL,
				conversation_key TEXT NOT NULL,
				inbound_message_date TEXT NOT NULL,
				attempts INTEGER NOT NULL DEFAULT 0,
				next_attempt_at INTEGER NOT NULL,
				created_at INTEGER NOT NULL,
				last_error TEXT
			);
			CREATE INDEX idx_follow_up_reply_completion_due
				ON follow_up_reply_completion_queue(next_attempt_at, inbound_message_id);
		`),
  },
  {
    name: "18_add_recipient_memory",
    sql: txn(`
			ALTER TABLE emails ADD COLUMN recipient_memory_origin TEXT
				CHECK(recipient_memory_origin IN (
					'live_inbound', 'accepted_outbound', 'admin_import'
				));
			CREATE TABLE recipient_interactions (
				source_email_id TEXT NOT NULL,
				address TEXT NOT NULL COLLATE NOCASE,
				direction TEXT NOT NULL CHECK(direction IN ('sent', 'received')),
				occurred_at TEXT NOT NULL,
				PRIMARY KEY(source_email_id, address, direction),
				FOREIGN KEY(source_email_id) REFERENCES emails(id) ON DELETE CASCADE
			);
			CREATE INDEX idx_recipient_interactions_address
				ON recipient_interactions(address, direction, occurred_at DESC);
			CREATE INDEX idx_recipient_interactions_occurred
				ON recipient_interactions(occurred_at DESC, address);
			CREATE TABLE recipient_interaction_meta (
				key TEXT PRIMARY KEY,
				value TEXT NOT NULL
			);
		`),
  },
  {
    name: "19_add_draft_create_replay",
    sql: txn(`
			ALTER TABLE emails ADD COLUMN draft_create_key TEXT;
			ALTER TABLE emails ADD COLUMN draft_create_fingerprint TEXT;
			CREATE UNIQUE INDEX idx_emails_draft_create_key
				ON emails(draft_create_key)
				WHERE draft_create_key IS NOT NULL;
		`),
  },
  {
    name: "20_add_today_brief_generation_claims",
    sql: txn(`
			CREATE TABLE today_brief_generation_claims (
				cache_key TEXT PRIMARY KEY,
				owner_user_id TEXT NOT NULL,
				claim_token TEXT NOT NULL,
				expires_at INTEGER NOT NULL,
				created_at INTEGER NOT NULL
			);
			CREATE INDEX idx_today_brief_generation_claim_expiry
				ON today_brief_generation_claims(expires_at, cache_key);
		`),
  },
  {
    name: "21_index_mailbox_attachments",
    sql: `
			CREATE INDEX IF NOT EXISTS idx_attachments_email_id_id
				ON attachments(email_id, id);
		`,
  },
  {
    name: "22_add_import_generation_claims",
    sql: `
			CREATE TABLE import_generation_claims (
				message_id TEXT PRIMARY KEY,
				claim_token TEXT NOT NULL,
				expires_at INTEGER NOT NULL,
				created_at INTEGER NOT NULL
			);
			CREATE INDEX idx_import_generation_claims_expiry
				ON import_generation_claims(expires_at, message_id);
		`,
  },
  {
    name: "23_add_mailbox_change_feed",
    sql: txn(`
			CREATE TABLE mailbox_changes (
				sequence INTEGER PRIMARY KEY AUTOINCREMENT,
				schema_version INTEGER NOT NULL CHECK(schema_version = 1),
				committed_at TEXT NOT NULL,
				resource TEXT NOT NULL CHECK(resource IN (
					'message', 'attachment', 'folder', 'label', 'message_label',
					'delivery', 'delivery_attempt'
				)),
				entity_id TEXT NOT NULL,
				parent_id TEXT,
				operation TEXT NOT NULL CHECK(operation IN ('created', 'updated', 'deleted'))
			);

			CREATE TRIGGER mailbox_changes_emails_insert AFTER INSERT ON emails BEGIN
				INSERT INTO mailbox_changes(schema_version, committed_at, resource, entity_id, parent_id, operation)
				VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'message', NEW.id, NULL, 'created');
			END;
			CREATE TRIGGER mailbox_changes_emails_update AFTER UPDATE ON emails BEGIN
				INSERT INTO mailbox_changes(schema_version, committed_at, resource, entity_id, parent_id, operation)
				VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'message', NEW.id, NULL, 'updated');
			END;
			CREATE TRIGGER mailbox_changes_emails_delete AFTER DELETE ON emails BEGIN
				INSERT INTO mailbox_changes(schema_version, committed_at, resource, entity_id, parent_id, operation)
				VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'message', OLD.id, NULL, 'deleted');
			END;

			CREATE TRIGGER mailbox_changes_attachments_insert AFTER INSERT ON attachments BEGIN
				INSERT INTO mailbox_changes(schema_version, committed_at, resource, entity_id, parent_id, operation)
				VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'attachment', NEW.id, NEW.email_id, 'created');
			END;
			CREATE TRIGGER mailbox_changes_attachments_update AFTER UPDATE ON attachments BEGIN
				INSERT INTO mailbox_changes(schema_version, committed_at, resource, entity_id, parent_id, operation)
				VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'attachment', NEW.id, NEW.email_id, 'updated');
			END;
			CREATE TRIGGER mailbox_changes_attachments_delete AFTER DELETE ON attachments BEGIN
				INSERT INTO mailbox_changes(schema_version, committed_at, resource, entity_id, parent_id, operation)
				VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'attachment', OLD.id, OLD.email_id, 'deleted');
			END;

			CREATE TRIGGER mailbox_changes_folders_insert AFTER INSERT ON folders BEGIN
				INSERT INTO mailbox_changes(schema_version, committed_at, resource, entity_id, parent_id, operation)
				VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'folder', NEW.id, NULL, 'created');
			END;
			CREATE TRIGGER mailbox_changes_folders_update AFTER UPDATE ON folders BEGIN
				INSERT INTO mailbox_changes(schema_version, committed_at, resource, entity_id, parent_id, operation)
				VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'folder', NEW.id, NULL, 'updated');
			END;
			CREATE TRIGGER mailbox_changes_folders_delete AFTER DELETE ON folders BEGIN
				INSERT INTO mailbox_changes(schema_version, committed_at, resource, entity_id, parent_id, operation)
				VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'folder', OLD.id, NULL, 'deleted');
			END;

			CREATE TRIGGER mailbox_changes_labels_insert AFTER INSERT ON labels BEGIN
				INSERT INTO mailbox_changes(schema_version, committed_at, resource, entity_id, parent_id, operation)
				VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'label', NEW.id, NULL, 'created');
			END;
			CREATE TRIGGER mailbox_changes_labels_update AFTER UPDATE ON labels BEGIN
				INSERT INTO mailbox_changes(schema_version, committed_at, resource, entity_id, parent_id, operation)
				VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'label', NEW.id, NULL, 'updated');
			END;
			CREATE TRIGGER mailbox_changes_labels_delete AFTER DELETE ON labels BEGIN
				INSERT INTO mailbox_changes(schema_version, committed_at, resource, entity_id, parent_id, operation)
				VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'label', OLD.id, NULL, 'deleted');
			END;

			CREATE TRIGGER mailbox_changes_email_labels_insert AFTER INSERT ON email_labels BEGIN
				INSERT INTO mailbox_changes(schema_version, committed_at, resource, entity_id, parent_id, operation)
				VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'message_label', NEW.email_id || ':' || NEW.label_id, NEW.email_id, 'created');
			END;
			CREATE TRIGGER mailbox_changes_email_labels_update AFTER UPDATE ON email_labels BEGIN
				INSERT INTO mailbox_changes(schema_version, committed_at, resource, entity_id, parent_id, operation)
				VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'message_label', NEW.email_id || ':' || NEW.label_id, NEW.email_id, 'updated');
			END;
			CREATE TRIGGER mailbox_changes_email_labels_delete AFTER DELETE ON email_labels BEGIN
				INSERT INTO mailbox_changes(schema_version, committed_at, resource, entity_id, parent_id, operation)
				VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'message_label', OLD.email_id || ':' || OLD.label_id, OLD.email_id, 'deleted');
			END;

			CREATE TRIGGER mailbox_changes_deliveries_insert AFTER INSERT ON outbound_deliveries BEGIN
				INSERT INTO mailbox_changes(schema_version, committed_at, resource, entity_id, parent_id, operation)
				VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'delivery', NEW.id, NEW.email_id, 'created');
			END;
			CREATE TRIGGER mailbox_changes_deliveries_update AFTER UPDATE ON outbound_deliveries BEGIN
				INSERT INTO mailbox_changes(schema_version, committed_at, resource, entity_id, parent_id, operation)
				VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'delivery', NEW.id, NEW.email_id, 'updated');
			END;
			CREATE TRIGGER mailbox_changes_deliveries_delete AFTER DELETE ON outbound_deliveries BEGIN
				INSERT INTO mailbox_changes(schema_version, committed_at, resource, entity_id, parent_id, operation)
				VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'delivery', OLD.id, OLD.email_id, 'deleted');
			END;

			CREATE TRIGGER mailbox_changes_delivery_attempts_insert AFTER INSERT ON outbound_delivery_attempts BEGIN
				INSERT INTO mailbox_changes(schema_version, committed_at, resource, entity_id, parent_id, operation)
				VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'delivery_attempt', NEW.id, NEW.delivery_id, 'created');
			END;
			CREATE TRIGGER mailbox_changes_delivery_attempts_update AFTER UPDATE ON outbound_delivery_attempts BEGIN
				INSERT INTO mailbox_changes(schema_version, committed_at, resource, entity_id, parent_id, operation)
				VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'delivery_attempt', NEW.id, NEW.delivery_id, 'updated');
			END;
			CREATE TRIGGER mailbox_changes_delivery_attempts_delete AFTER DELETE ON outbound_delivery_attempts BEGIN
				INSERT INTO mailbox_changes(schema_version, committed_at, resource, entity_id, parent_id, operation)
				VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'delivery_attempt', OLD.id, OLD.delivery_id, 'deleted');
			END;
		`),
  },
  {
    name: "24_add_mail_people_projection",
    sql: txn(`
			ALTER TABLE emails ADD COLUMN sender_name TEXT;
			CREATE INDEX idx_emails_people_backfill
				ON emails(date DESC, id ASC);

			CREATE TABLE mail_people (
				id TEXT PRIMARY KEY,
				address TEXT NOT NULL COLLATE NOCASE UNIQUE,
				domain TEXT NOT NULL,
				created_at TEXT NOT NULL
			);

			CREATE TABLE mail_message_participants (
				source_email_id TEXT NOT NULL,
				person_id TEXT NOT NULL,
				role TEXT NOT NULL CHECK(role IN ('from', 'to', 'cc', 'bcc')),
				direction TEXT NOT NULL CHECK(direction IN ('sent', 'received')),
				occurred_at TEXT NOT NULL,
				conversation_id TEXT NOT NULL,
				origin TEXT NOT NULL CHECK(origin IN (
					'live_inbound', 'accepted_outbound', 'admin_import'
				)),
				observed_name TEXT,
				PRIMARY KEY(source_email_id, person_id, role),
				FOREIGN KEY(source_email_id) REFERENCES emails(id) ON DELETE CASCADE,
				FOREIGN KEY(person_id) REFERENCES mail_people(id) ON DELETE CASCADE
			);

			CREATE INDEX idx_mail_participants_person_time
				ON mail_message_participants(person_id, occurred_at DESC, source_email_id);
			CREATE INDEX idx_mail_participants_conversation_person
				ON mail_message_participants(conversation_id, person_id, occurred_at DESC);
			CREATE INDEX idx_mail_people_domain_address
				ON mail_people(domain, address);

			CREATE TABLE people_projection_state (
				id INTEGER PRIMARY KEY CHECK(id = 1),
				schema_version INTEGER NOT NULL CHECK(schema_version = 1),
				status TEXT NOT NULL CHECK(status IN ('building', 'ready', 'failed')),
				baseline_change_sequence INTEGER NOT NULL,
				applied_change_sequence INTEGER NOT NULL,
				backfill_date TEXT,
				backfill_message_id TEXT,
				processed_messages INTEGER NOT NULL,
				started_at TEXT NOT NULL,
				completed_at TEXT,
				last_error TEXT
			);
		`),
  },
  {
    name: "25_add_durable_push_outbox",
    sql: txn(`
			ALTER TABLE push_subscriptions ADD COLUMN generation INTEGER NOT NULL DEFAULT 1;
			ALTER TABLE push_subscriptions ADD COLUMN last_push_attempt_at TEXT;
			ALTER TABLE push_subscriptions ADD COLUMN last_push_accepted_at TEXT;
			ALTER TABLE push_subscriptions ADD COLUMN last_push_failure_at TEXT;
			ALTER TABLE push_subscriptions ADD COLUMN last_push_failure_reason TEXT;
			ALTER TABLE push_subscriptions ADD COLUMN consecutive_push_failures INTEGER NOT NULL DEFAULT 0;

			CREATE TABLE push_notifications (
				id TEXT PRIMARY KEY,
				email_id TEXT NOT NULL UNIQUE,
				mailbox_id TEXT NOT NULL,
				payload_json TEXT NOT NULL,
				state TEXT NOT NULL CHECK(state IN ('pending', 'completed', 'no_targets', 'expired')),
				target_count INTEGER NOT NULL CHECK(target_count >= 0),
				created_at TEXT NOT NULL,
				expires_at TEXT NOT NULL,
				completed_at TEXT,
				FOREIGN KEY(email_id) REFERENCES emails(id) ON DELETE CASCADE
			);

			CREATE INDEX idx_push_notifications_state_expiry
				ON push_notifications(state, expires_at);
			CREATE INDEX idx_push_notifications_retention
				ON push_notifications(state, completed_at, created_at);

			CREATE TABLE push_notification_deliveries (
				notification_id TEXT NOT NULL,
				subscription_id TEXT NOT NULL,
				target_user_id TEXT NOT NULL,
				status TEXT NOT NULL CHECK(status IN ('pending', 'sending', 'retrying', 'accepted', 'terminal')),
				attempt_count INTEGER NOT NULL DEFAULT 0 CHECK(attempt_count >= 0),
				next_attempt_at TEXT NOT NULL,
				lease_token TEXT,
				lease_expires_at TEXT,
				attempted_subscription_generation INTEGER,
				last_reason TEXT,
				last_http_status INTEGER,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL,
				accepted_at TEXT,
				terminal_at TEXT,
				PRIMARY KEY(notification_id, subscription_id),
				FOREIGN KEY(notification_id) REFERENCES push_notifications(id) ON DELETE CASCADE
			);

			CREATE INDEX idx_push_deliveries_due
				ON push_notification_deliveries(status, next_attempt_at, notification_id, subscription_id);
			CREATE INDEX idx_push_deliveries_actor_health
				ON push_notification_deliveries(target_user_id, updated_at DESC, notification_id);
		`),
  },
  {
    name: "26_add_inbound_automation_rules",
    sql: txn(`
			CREATE TABLE automation_rule_state (
				id INTEGER PRIMARY KEY CHECK(id = 1),
				ruleset_generation INTEGER NOT NULL DEFAULT 0 CHECK(ruleset_generation >= 0),
				order_revision INTEGER NOT NULL DEFAULT 0 CHECK(order_revision >= 0),
				updated_at TEXT NOT NULL
			);
			INSERT INTO automation_rule_state(id, ruleset_generation, order_revision, updated_at)
			VALUES (1, 0, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));

			CREATE TABLE automation_rules (
				id TEXT PRIMARY KEY,
				name TEXT NOT NULL,
				normalized_name TEXT NOT NULL,
				state TEXT NOT NULL CHECK(state IN (
					'draft', 'enabled', 'disabled', 'needs_attention', 'archived'
				)),
				active_version INTEGER,
				draft_version INTEGER,
				next_version INTEGER NOT NULL DEFAULT 1 CHECK(next_version >= 1),
				position INTEGER NOT NULL CHECK(position >= 0),
				revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
				created_by TEXT NOT NULL,
				created_at TEXT NOT NULL,
				updated_by TEXT NOT NULL,
				updated_at TEXT NOT NULL,
				archived_by TEXT,
				archived_at TEXT
			);
			CREATE UNIQUE INDEX idx_automation_rules_active_name
				ON automation_rules(normalized_name) WHERE state <> 'archived';
			CREATE INDEX idx_automation_rules_order
				ON automation_rules(state, position, id);

			CREATE TABLE automation_rule_versions (
				rule_id TEXT NOT NULL,
				version INTEGER NOT NULL CHECK(version >= 1),
				schema_version INTEGER NOT NULL CHECK(schema_version = 1),
				definition_json TEXT NOT NULL,
				definition_fingerprint TEXT NOT NULL,
				created_by TEXT NOT NULL,
				created_at TEXT NOT NULL,
				PRIMARY KEY(rule_id, version),
				FOREIGN KEY(rule_id) REFERENCES automation_rules(id) ON DELETE CASCADE
			);
			CREATE INDEX idx_automation_rule_versions_created
				ON automation_rule_versions(rule_id, created_at);

			CREATE TABLE automation_rule_label_refs (
				rule_id TEXT NOT NULL,
				version INTEGER NOT NULL,
				label_id TEXT NOT NULL,
				PRIMARY KEY(rule_id, version, label_id),
				FOREIGN KEY(rule_id, version) REFERENCES automation_rule_versions(rule_id, version) ON DELETE CASCADE,
				FOREIGN KEY(label_id) REFERENCES labels(id) ON DELETE RESTRICT
			);
			CREATE INDEX idx_automation_rule_label_target
				ON automation_rule_label_refs(label_id, rule_id);

			CREATE TABLE automation_rule_folder_refs (
				rule_id TEXT NOT NULL,
				version INTEGER NOT NULL,
				folder_id TEXT NOT NULL,
				PRIMARY KEY(rule_id, version, folder_id),
				FOREIGN KEY(rule_id, version) REFERENCES automation_rule_versions(rule_id, version) ON DELETE CASCADE,
				FOREIGN KEY(folder_id) REFERENCES folders(id) ON DELETE RESTRICT
			);
			CREATE INDEX idx_automation_rule_folder_target
				ON automation_rule_folder_refs(folder_id, rule_id);

			CREATE TABLE automation_runs (
				id TEXT PRIMARY KEY,
				trigger_kind TEXT NOT NULL CHECK(trigger_kind = 'live_inbound'),
				trigger_message_id TEXT NOT NULL UNIQUE,
				ruleset_generation INTEGER NOT NULL,
				state TEXT NOT NULL CHECK(state IN (
					'pending', 'processing', 'no_match', 'applied',
					'applied_with_skips', 'failed'
				)),
				attempt_count INTEGER NOT NULL DEFAULT 0 CHECK(attempt_count >= 0),
				next_attempt_at TEXT,
				lease_token TEXT,
				lease_expires_at TEXT,
				started_at TEXT,
				completed_at TEXT,
				evaluated_count INTEGER NOT NULL DEFAULT 0,
				matched_count INTEGER NOT NULL DEFAULT 0,
				applied_count INTEGER NOT NULL DEFAULT 0,
				stopped_by_rule_id TEXT,
				failure_category TEXT,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL,
				FOREIGN KEY(trigger_message_id) REFERENCES emails(id) ON DELETE CASCADE
			);
			CREATE INDEX idx_automation_runs_due
				ON automation_runs(state, next_attempt_at, id);
			CREATE INDEX idx_automation_runs_lease
				ON automation_runs(state, lease_expires_at, id);
			CREATE INDEX idx_automation_runs_history
				ON automation_runs(completed_at, id);

			CREATE TABLE automation_run_rules (
				run_id TEXT NOT NULL,
				ordinal INTEGER NOT NULL,
				rule_id TEXT NOT NULL,
				rule_name TEXT NOT NULL,
				rule_version INTEGER NOT NULL,
				definition_json TEXT NOT NULL,
				definition_fingerprint TEXT NOT NULL,
				PRIMARY KEY(run_id, ordinal),
				FOREIGN KEY(run_id) REFERENCES automation_runs(id) ON DELETE CASCADE
			);
			CREATE UNIQUE INDEX idx_automation_run_rules_identity
				ON automation_run_rules(run_id, rule_id);

			CREATE TABLE automation_run_results (
				run_id TEXT NOT NULL,
				ordinal INTEGER NOT NULL,
				rule_id TEXT NOT NULL,
				rule_name TEXT NOT NULL,
				rule_version INTEGER NOT NULL,
				outcome TEXT NOT NULL CHECK(outcome IN (
					'not_matched', 'applied', 'already_satisfied', 'skipped_conflict',
					'skipped_invalid_target', 'skipped_scope_changed', 'stopped'
				)),
				matched_condition_indexes_json TEXT NOT NULL,
				planned_actions_json TEXT NOT NULL,
				action_results_json TEXT NOT NULL,
				failure_category TEXT,
				attempt_count INTEGER NOT NULL,
				created_at TEXT NOT NULL,
				PRIMARY KEY(run_id, ordinal),
				FOREIGN KEY(run_id) REFERENCES automation_runs(id) ON DELETE CASCADE
			);

			CREATE TABLE automation_run_label_refs (
				run_id TEXT NOT NULL,
				label_id TEXT NOT NULL,
				PRIMARY KEY(run_id, label_id),
				FOREIGN KEY(run_id) REFERENCES automation_runs(id) ON DELETE CASCADE,
				FOREIGN KEY(label_id) REFERENCES labels(id) ON DELETE RESTRICT
			);
			CREATE INDEX idx_automation_run_label_target
				ON automation_run_label_refs(label_id, run_id);

			CREATE TABLE automation_run_folder_refs (
				run_id TEXT NOT NULL,
				folder_id TEXT NOT NULL,
				PRIMARY KEY(run_id, folder_id),
				FOREIGN KEY(run_id) REFERENCES automation_runs(id) ON DELETE CASCADE,
				FOREIGN KEY(folder_id) REFERENCES folders(id) ON DELETE RESTRICT
			);
			CREATE INDEX idx_automation_run_folder_target
				ON automation_run_folder_refs(folder_id, run_id);

			CREATE TABLE automation_rule_tests (
				id TEXT PRIMARY KEY,
				actor_id TEXT NOT NULL,
				rule_id TEXT,
				rule_version INTEGER,
				definition_json TEXT NOT NULL,
				definition_fingerprint TEXT NOT NULL,
				evaluated_count INTEGER NOT NULL CHECK(evaluated_count >= 0),
				matched_count INTEGER NOT NULL CHECK(matched_count >= 0),
				acknowledged_zero INTEGER NOT NULL DEFAULT 0 CHECK(acknowledged_zero IN (0, 1)),
				result_json TEXT NOT NULL,
				created_at TEXT NOT NULL,
				expires_at TEXT NOT NULL
			);
			CREATE INDEX idx_automation_rule_tests_rule_created
				ON automation_rule_tests(rule_id, created_at);
			CREATE INDEX idx_automation_rule_tests_retention
				ON automation_rule_tests(expires_at, created_at, id);

			DROP TRIGGER mailbox_changes_emails_insert;
			DROP TRIGGER mailbox_changes_emails_update;
			DROP TRIGGER mailbox_changes_emails_delete;
			DROP TRIGGER mailbox_changes_attachments_insert;
			DROP TRIGGER mailbox_changes_attachments_update;
			DROP TRIGGER mailbox_changes_attachments_delete;
			DROP TRIGGER mailbox_changes_folders_insert;
			DROP TRIGGER mailbox_changes_folders_update;
			DROP TRIGGER mailbox_changes_folders_delete;
			DROP TRIGGER mailbox_changes_labels_insert;
			DROP TRIGGER mailbox_changes_labels_update;
			DROP TRIGGER mailbox_changes_labels_delete;
			DROP TRIGGER mailbox_changes_email_labels_insert;
			DROP TRIGGER mailbox_changes_email_labels_update;
			DROP TRIGGER mailbox_changes_email_labels_delete;
			DROP TRIGGER mailbox_changes_deliveries_insert;
			DROP TRIGGER mailbox_changes_deliveries_update;
			DROP TRIGGER mailbox_changes_deliveries_delete;
			DROP TRIGGER mailbox_changes_delivery_attempts_insert;
			DROP TRIGGER mailbox_changes_delivery_attempts_update;
			DROP TRIGGER mailbox_changes_delivery_attempts_delete;

			ALTER TABLE mailbox_changes RENAME TO mailbox_changes_v1;
			CREATE TABLE mailbox_changes (
				sequence INTEGER PRIMARY KEY AUTOINCREMENT,
				schema_version INTEGER NOT NULL CHECK(schema_version = 1),
				committed_at TEXT NOT NULL,
				resource TEXT NOT NULL CHECK(resource IN (
					'message', 'attachment', 'folder', 'label', 'message_label',
					'delivery', 'delivery_attempt', 'automation_rule', 'automation_run'
				)),
				entity_id TEXT NOT NULL,
				parent_id TEXT,
				operation TEXT NOT NULL CHECK(operation IN ('created', 'updated', 'deleted'))
			);
			INSERT INTO mailbox_changes(sequence, schema_version, committed_at, resource, entity_id, parent_id, operation)
			SELECT sequence, schema_version, committed_at, resource, entity_id, parent_id, operation
			FROM mailbox_changes_v1 ORDER BY sequence;
			DROP TABLE mailbox_changes_v1;

			CREATE TRIGGER mailbox_changes_emails_insert AFTER INSERT ON emails BEGIN
				INSERT INTO mailbox_changes(schema_version, committed_at, resource, entity_id, parent_id, operation)
				VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'message', NEW.id, NULL, 'created');
			END;
			CREATE TRIGGER mailbox_changes_emails_update AFTER UPDATE ON emails BEGIN
				INSERT INTO mailbox_changes(schema_version, committed_at, resource, entity_id, parent_id, operation)
				VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'message', NEW.id, NULL, 'updated');
			END;
			CREATE TRIGGER mailbox_changes_emails_delete AFTER DELETE ON emails BEGIN
				INSERT INTO mailbox_changes(schema_version, committed_at, resource, entity_id, parent_id, operation)
				VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'message', OLD.id, NULL, 'deleted');
			END;
			CREATE TRIGGER mailbox_changes_attachments_insert AFTER INSERT ON attachments BEGIN
				INSERT INTO mailbox_changes(schema_version, committed_at, resource, entity_id, parent_id, operation)
				VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'attachment', NEW.id, NEW.email_id, 'created');
			END;
			CREATE TRIGGER mailbox_changes_attachments_update AFTER UPDATE ON attachments BEGIN
				INSERT INTO mailbox_changes(schema_version, committed_at, resource, entity_id, parent_id, operation)
				VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'attachment', NEW.id, NEW.email_id, 'updated');
			END;
			CREATE TRIGGER mailbox_changes_attachments_delete AFTER DELETE ON attachments BEGIN
				INSERT INTO mailbox_changes(schema_version, committed_at, resource, entity_id, parent_id, operation)
				VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'attachment', OLD.id, OLD.email_id, 'deleted');
			END;
			CREATE TRIGGER mailbox_changes_folders_insert AFTER INSERT ON folders BEGIN
				INSERT INTO mailbox_changes(schema_version, committed_at, resource, entity_id, parent_id, operation)
				VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'folder', NEW.id, NULL, 'created');
			END;
			CREATE TRIGGER mailbox_changes_folders_update AFTER UPDATE ON folders BEGIN
				INSERT INTO mailbox_changes(schema_version, committed_at, resource, entity_id, parent_id, operation)
				VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'folder', NEW.id, NULL, 'updated');
			END;
			CREATE TRIGGER mailbox_changes_folders_delete AFTER DELETE ON folders BEGIN
				INSERT INTO mailbox_changes(schema_version, committed_at, resource, entity_id, parent_id, operation)
				VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'folder', OLD.id, NULL, 'deleted');
			END;
			CREATE TRIGGER mailbox_changes_labels_insert AFTER INSERT ON labels BEGIN
				INSERT INTO mailbox_changes(schema_version, committed_at, resource, entity_id, parent_id, operation)
				VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'label', NEW.id, NULL, 'created');
			END;
			CREATE TRIGGER mailbox_changes_labels_update AFTER UPDATE ON labels BEGIN
				INSERT INTO mailbox_changes(schema_version, committed_at, resource, entity_id, parent_id, operation)
				VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'label', NEW.id, NULL, 'updated');
			END;
			CREATE TRIGGER mailbox_changes_labels_delete AFTER DELETE ON labels BEGIN
				INSERT INTO mailbox_changes(schema_version, committed_at, resource, entity_id, parent_id, operation)
				VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'label', OLD.id, NULL, 'deleted');
			END;
			CREATE TRIGGER mailbox_changes_email_labels_insert AFTER INSERT ON email_labels BEGIN
				INSERT INTO mailbox_changes(schema_version, committed_at, resource, entity_id, parent_id, operation)
				VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'message_label', NEW.email_id || ':' || NEW.label_id, NEW.email_id, 'created');
			END;
			CREATE TRIGGER mailbox_changes_email_labels_update AFTER UPDATE ON email_labels BEGIN
				INSERT INTO mailbox_changes(schema_version, committed_at, resource, entity_id, parent_id, operation)
				VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'message_label', NEW.email_id || ':' || NEW.label_id, NEW.email_id, 'updated');
			END;
			CREATE TRIGGER mailbox_changes_email_labels_delete AFTER DELETE ON email_labels BEGIN
				INSERT INTO mailbox_changes(schema_version, committed_at, resource, entity_id, parent_id, operation)
				VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'message_label', OLD.email_id || ':' || OLD.label_id, OLD.email_id, 'deleted');
			END;
			CREATE TRIGGER mailbox_changes_deliveries_insert AFTER INSERT ON outbound_deliveries BEGIN
				INSERT INTO mailbox_changes(schema_version, committed_at, resource, entity_id, parent_id, operation)
				VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'delivery', NEW.id, NEW.email_id, 'created');
			END;
			CREATE TRIGGER mailbox_changes_deliveries_update AFTER UPDATE ON outbound_deliveries BEGIN
				INSERT INTO mailbox_changes(schema_version, committed_at, resource, entity_id, parent_id, operation)
				VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'delivery', NEW.id, NEW.email_id, 'updated');
			END;
			CREATE TRIGGER mailbox_changes_deliveries_delete AFTER DELETE ON outbound_deliveries BEGIN
				INSERT INTO mailbox_changes(schema_version, committed_at, resource, entity_id, parent_id, operation)
				VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'delivery', OLD.id, OLD.email_id, 'deleted');
			END;
			CREATE TRIGGER mailbox_changes_delivery_attempts_insert AFTER INSERT ON outbound_delivery_attempts BEGIN
				INSERT INTO mailbox_changes(schema_version, committed_at, resource, entity_id, parent_id, operation)
				VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'delivery_attempt', NEW.id, NEW.delivery_id, 'created');
			END;
			CREATE TRIGGER mailbox_changes_delivery_attempts_update AFTER UPDATE ON outbound_delivery_attempts BEGIN
				INSERT INTO mailbox_changes(schema_version, committed_at, resource, entity_id, parent_id, operation)
				VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'delivery_attempt', NEW.id, NEW.delivery_id, 'updated');
			END;
			CREATE TRIGGER mailbox_changes_delivery_attempts_delete AFTER DELETE ON outbound_delivery_attempts BEGIN
				INSERT INTO mailbox_changes(schema_version, committed_at, resource, entity_id, parent_id, operation)
				VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'delivery_attempt', OLD.id, OLD.delivery_id, 'deleted');
			END;
			CREATE TRIGGER mailbox_changes_automation_rules_insert AFTER INSERT ON automation_rules BEGIN
				INSERT INTO mailbox_changes(schema_version, committed_at, resource, entity_id, parent_id, operation)
				VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'automation_rule', NEW.id, NULL, 'created');
			END;
			CREATE TRIGGER mailbox_changes_automation_rules_update AFTER UPDATE ON automation_rules BEGIN
				INSERT INTO mailbox_changes(schema_version, committed_at, resource, entity_id, parent_id, operation)
				VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'automation_rule', NEW.id, NULL, 'updated');
			END;
			CREATE TRIGGER mailbox_changes_automation_runs_insert AFTER INSERT ON automation_runs BEGIN
				INSERT INTO mailbox_changes(schema_version, committed_at, resource, entity_id, parent_id, operation)
				VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'automation_run', NEW.id, NEW.trigger_message_id, 'created');
			END;
			CREATE TRIGGER mailbox_changes_automation_runs_terminal_update
			AFTER UPDATE OF state ON automation_runs
			WHEN OLD.state <> NEW.state AND NEW.state IN ('no_match', 'applied', 'applied_with_skips', 'failed')
			BEGIN
				INSERT INTO mailbox_changes(schema_version, committed_at, resource, entity_id, parent_id, operation)
				VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'automation_run', NEW.id, NEW.trigger_message_id, 'updated');
			END;
		`),
  },
  {
    name: "27_add_semantic_message_projection",
    sql: txn(`
			CREATE TABLE semantic_message_versions (
				message_id TEXT PRIMARY KEY,
				version INTEGER NOT NULL CHECK(version > 0),
				FOREIGN KEY(message_id) REFERENCES emails(id) ON DELETE CASCADE
			);
			INSERT INTO semantic_message_versions(message_id, version)
			SELECT id, 1 FROM emails;

			CREATE TABLE semantic_projection_state (
				id INTEGER PRIMARY KEY CHECK(id = 1),
				schema_version INTEGER NOT NULL CHECK(schema_version = 1),
				policy_version INTEGER NOT NULL CHECK(policy_version = 1),
				chunk_version INTEGER NOT NULL CHECK(chunk_version = 1),
				status TEXT NOT NULL CHECK(status IN ('building', 'ready', 'failed')),
				baseline_change_sequence INTEGER NOT NULL CHECK(baseline_change_sequence >= 0),
				applied_change_sequence INTEGER NOT NULL CHECK(applied_change_sequence >= 0),
				backfill_date TEXT,
				backfill_message_id TEXT,
				processed_messages INTEGER NOT NULL DEFAULT 0 CHECK(processed_messages >= 0),
				started_at TEXT NOT NULL,
				completed_at TEXT,
				last_error_code TEXT
			);

			CREATE TABLE semantic_sources (
				source_id TEXT PRIMARY KEY,
				message_id TEXT NOT NULL UNIQUE,
				source_fingerprint TEXT NOT NULL,
				source_sequence INTEGER NOT NULL CHECK(source_sequence >= 0),
				folder_id TEXT NOT NULL,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL,
				UNIQUE(source_id, message_id),
				FOREIGN KEY(message_id) REFERENCES emails(id) ON DELETE CASCADE
			);

			CREATE TABLE semantic_chunks (
				vector_id TEXT PRIMARY KEY,
				source_id TEXT NOT NULL,
				message_id TEXT NOT NULL,
				source_fingerprint TEXT NOT NULL,
				ordinal INTEGER NOT NULL CHECK(ordinal >= 0 AND ordinal < 100),
				content TEXT NOT NULL,
				created_at TEXT NOT NULL,
				UNIQUE(source_id, ordinal),
				FOREIGN KEY(source_id, message_id)
					REFERENCES semantic_sources(source_id, message_id) ON DELETE CASCADE,
				FOREIGN KEY(message_id) REFERENCES emails(id) ON DELETE CASCADE
			);

			CREATE VIRTUAL TABLE semantic_chunks_fts USING fts5(
				vector_id UNINDEXED,
				content,
				tokenize = 'unicode61 remove_diacritics 2'
			);

			CREATE TABLE semantic_index_jobs (
				vector_id TEXT PRIMARY KEY,
				operation TEXT NOT NULL CHECK(operation IN ('upsert', 'delete')),
				state TEXT NOT NULL CHECK(state IN ('pending', 'processing', 'submitted', 'failed')),
				attempt_count INTEGER NOT NULL DEFAULT 0 CHECK(attempt_count >= 0),
				next_attempt_at INTEGER NOT NULL,
				lease_token TEXT,
				lease_expires_at INTEGER,
				submitted_at INTEGER,
				mutation_id TEXT,
				last_error_code TEXT,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL
			);
			CREATE INDEX idx_semantic_jobs_due
				ON semantic_index_jobs(state, next_attempt_at, vector_id);
			CREATE INDEX idx_semantic_chunks_message
				ON semantic_chunks(message_id, ordinal);

			CREATE TRIGGER semantic_message_version_insert AFTER INSERT ON emails BEGIN
				INSERT INTO semantic_message_versions(message_id, version) VALUES (NEW.id, 1);
			END;
			CREATE TRIGGER semantic_message_version_content_update
			AFTER UPDATE OF subject, sender, recipient, cc, bcc, date, body ON emails
			WHEN OLD.subject IS NOT NEW.subject
			  OR OLD.sender IS NOT NEW.sender
			  OR OLD.recipient IS NOT NEW.recipient
			  OR OLD.cc IS NOT NEW.cc
			  OR OLD.bcc IS NOT NEW.bcc
			  OR OLD.date IS NOT NEW.date
			  OR OLD.body IS NOT NEW.body
			BEGIN
				UPDATE semantic_message_versions SET version = version + 1
				WHERE message_id = NEW.id;
			END;

			CREATE TRIGGER semantic_chunks_fts_insert AFTER INSERT ON semantic_chunks BEGIN
				INSERT INTO semantic_chunks_fts(vector_id, content)
				VALUES (NEW.vector_id, NEW.content);
			END;
			CREATE TRIGGER semantic_chunks_fts_delete BEFORE DELETE ON semantic_chunks BEGIN
				DELETE FROM semantic_chunks_fts WHERE vector_id = OLD.vector_id;
			END;
			CREATE TRIGGER semantic_chunks_enqueue_upsert AFTER INSERT ON semantic_chunks BEGIN
				INSERT INTO semantic_index_jobs(
					vector_id, operation, state, attempt_count, next_attempt_at,
					lease_token, lease_expires_at, submitted_at, mutation_id, last_error_code,
					created_at, updated_at
				) VALUES (
					NEW.vector_id, 'upsert', 'pending', 0, 0,
					NULL, NULL, NULL, NULL, NULL,
					strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
					strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
				)
				ON CONFLICT(vector_id) DO UPDATE SET
					operation = 'upsert', state = 'pending', attempt_count = 0,
					next_attempt_at = 0, lease_token = NULL, lease_expires_at = NULL,
					submitted_at = NULL, mutation_id = NULL, last_error_code = NULL,
					updated_at = excluded.updated_at;
			END;
			CREATE TRIGGER semantic_chunks_enqueue_delete BEFORE DELETE ON semantic_chunks BEGIN
				INSERT INTO semantic_index_jobs(
					vector_id, operation, state, attempt_count, next_attempt_at,
					lease_token, lease_expires_at, submitted_at, mutation_id, last_error_code,
					created_at, updated_at
				) VALUES (
					OLD.vector_id, 'delete', 'pending', 0, 0,
					NULL, NULL, NULL, NULL, NULL,
					strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
					strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
				)
				ON CONFLICT(vector_id) DO UPDATE SET
					operation = 'delete', state = 'pending', attempt_count = 0,
					next_attempt_at = 0, lease_token = NULL, lease_expires_at = NULL,
					submitted_at = NULL, mutation_id = NULL, last_error_code = NULL,
					updated_at = excluded.updated_at;
			END;

			CREATE TRIGGER semantic_sources_invalidate_on_message_content_change
			AFTER UPDATE OF subject, sender, recipient, cc, bcc, date, body ON emails
			WHEN OLD.subject IS NOT NEW.subject
			  OR OLD.sender IS NOT NEW.sender
			  OR OLD.recipient IS NOT NEW.recipient
			  OR OLD.cc IS NOT NEW.cc
			  OR OLD.bcc IS NOT NEW.bcc
			  OR OLD.date IS NOT NEW.date
			  OR OLD.body IS NOT NEW.body
			BEGIN
				DELETE FROM semantic_sources WHERE message_id = NEW.id;
			END;
			CREATE TRIGGER semantic_sources_invalidate_on_excluded_folder
			AFTER UPDATE OF folder_id ON emails
			WHEN OLD.folder_id IS NOT NEW.folder_id
			 AND NEW.folder_id IN ('draft', 'outbox', 'trash', 'spam', '_cancelled_outbound')
			BEGIN
				DELETE FROM semantic_sources WHERE message_id = NEW.id;
			END;
			CREATE TRIGGER semantic_sources_track_eligible_folder
			AFTER UPDATE OF folder_id ON emails
			WHEN OLD.folder_id IS NOT NEW.folder_id
			 AND NEW.folder_id NOT IN ('draft', 'outbox', 'trash', 'spam', '_cancelled_outbound')
			BEGIN
				UPDATE semantic_sources SET folder_id = NEW.folder_id,
					updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
				WHERE message_id = NEW.id;
			END;
		`),
  },
  {
    name: "28_add_semantic_attachment_evidence",
    sql: txn(`
			DROP TRIGGER semantic_chunks_fts_insert;
			DROP TRIGGER semantic_chunks_fts_delete;
			DROP TRIGGER semantic_chunks_enqueue_upsert;
			DROP TRIGGER semantic_chunks_enqueue_delete;
			DROP TRIGGER semantic_sources_invalidate_on_message_content_change;
			DROP TRIGGER semantic_sources_invalidate_on_excluded_folder;
			DROP TRIGGER semantic_sources_track_eligible_folder;

			ALTER TABLE semantic_projection_state RENAME TO semantic_projection_state_v1;
			ALTER TABLE semantic_sources RENAME TO semantic_sources_v1;
			ALTER TABLE semantic_chunks RENAME TO semantic_chunks_v1;
			DROP TABLE semantic_chunks_fts;

			CREATE TABLE semantic_projection_state (
				id INTEGER PRIMARY KEY CHECK(id = 1),
				schema_version INTEGER NOT NULL CHECK(schema_version = 2),
				policy_version INTEGER NOT NULL CHECK(policy_version = 1),
				chunk_version INTEGER NOT NULL CHECK(chunk_version = 1),
				status TEXT NOT NULL CHECK(status IN ('building', 'ready', 'failed')),
				baseline_change_sequence INTEGER NOT NULL CHECK(baseline_change_sequence >= 0),
				applied_change_sequence INTEGER NOT NULL CHECK(applied_change_sequence >= 0),
				backfill_date TEXT,
				backfill_message_id TEXT,
				processed_messages INTEGER NOT NULL DEFAULT 0 CHECK(processed_messages >= 0),
				attachment_status TEXT NOT NULL CHECK(attachment_status IN ('building', 'ready', 'failed')),
				attachment_extraction_version INTEGER NOT NULL CHECK(attachment_extraction_version > 0),
				attachment_policy_version INTEGER NOT NULL CHECK(attachment_policy_version > 0),
				attachment_chunk_version INTEGER NOT NULL CHECK(attachment_chunk_version > 0),
				attachment_backfill_date TEXT,
				attachment_backfill_message_id TEXT,
				attachment_backfill_id TEXT,
				processed_attachments INTEGER NOT NULL DEFAULT 0 CHECK(processed_attachments >= 0),
				attachment_last_error_code TEXT,
				started_at TEXT NOT NULL,
				completed_at TEXT,
				last_error_code TEXT
			);
			INSERT INTO semantic_projection_state(
				id, schema_version, policy_version, chunk_version, status,
				baseline_change_sequence, applied_change_sequence, backfill_date,
				backfill_message_id, processed_messages, attachment_status,
				attachment_extraction_version,
				attachment_policy_version, attachment_chunk_version,
				attachment_backfill_date, attachment_backfill_message_id,
				attachment_backfill_id, processed_attachments,
				attachment_last_error_code, started_at, completed_at,
				last_error_code
			)
			SELECT 1, 2, policy_version, chunk_version, status,
				baseline_change_sequence, applied_change_sequence,
				backfill_date, backfill_message_id, processed_messages, 'building', 1, 1, 1,
				NULL, NULL, NULL, 0, NULL, started_at, completed_at, last_error_code
			FROM semantic_projection_state_v1 WHERE id = 1;

			CREATE TABLE semantic_sources (
				source_id TEXT PRIMARY KEY,
				source_type TEXT NOT NULL CHECK(source_type IN ('message', 'attachment')),
				message_id TEXT NOT NULL,
				attachment_id TEXT,
				attachment_filename TEXT,
				extraction_version INTEGER NOT NULL DEFAULT 0 CHECK(extraction_version >= 0),
				attachment_policy_version INTEGER NOT NULL DEFAULT 0 CHECK(attachment_policy_version >= 0),
				attachment_chunk_version INTEGER NOT NULL DEFAULT 0 CHECK(attachment_chunk_version >= 0),
				source_fingerprint TEXT NOT NULL,
				source_sequence INTEGER NOT NULL CHECK(source_sequence >= 0),
				folder_id TEXT NOT NULL,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL,
				CHECK(
					(source_type = 'message' AND attachment_id IS NULL AND attachment_filename IS NULL
					 AND extraction_version = 0 AND attachment_policy_version = 0 AND attachment_chunk_version = 0)
					OR
					(source_type = 'attachment' AND attachment_id IS NOT NULL AND attachment_filename IS NOT NULL
					 AND extraction_version > 0 AND attachment_policy_version > 0 AND attachment_chunk_version > 0)
				),
				FOREIGN KEY(message_id) REFERENCES emails(id) ON DELETE CASCADE,
				FOREIGN KEY(attachment_id) REFERENCES attachments(id) ON DELETE CASCADE
			);
			INSERT INTO semantic_sources(
				source_id, source_type, message_id, attachment_id, attachment_filename,
				extraction_version, attachment_policy_version, attachment_chunk_version,
				source_fingerprint, source_sequence, folder_id,
				created_at, updated_at
			)
			SELECT source_id, 'message', message_id, NULL, NULL, 0, 0, 0,
				source_fingerprint, source_sequence, folder_id, created_at, updated_at
			FROM semantic_sources_v1;

			CREATE TABLE semantic_chunks (
				vector_id TEXT PRIMARY KEY,
				source_id TEXT NOT NULL,
				source_type TEXT NOT NULL CHECK(source_type IN ('message', 'attachment')),
				message_id TEXT NOT NULL,
				attachment_id TEXT,
				source_fingerprint TEXT NOT NULL,
				ordinal INTEGER NOT NULL CHECK(ordinal >= 0 AND ordinal < 100),
				content TEXT NOT NULL,
				excerpt TEXT NOT NULL,
				created_at TEXT NOT NULL,
				CHECK(
					(source_type = 'message' AND attachment_id IS NULL)
					OR (source_type = 'attachment' AND attachment_id IS NOT NULL)
				),
				UNIQUE(source_id, ordinal),
				FOREIGN KEY(source_id) REFERENCES semantic_sources(source_id) ON DELETE CASCADE,
				FOREIGN KEY(message_id) REFERENCES emails(id) ON DELETE CASCADE,
				FOREIGN KEY(attachment_id) REFERENCES attachments(id) ON DELETE CASCADE
			);
			INSERT INTO semantic_chunks(
				vector_id, source_id, source_type, message_id, attachment_id,
				source_fingerprint, ordinal, content, excerpt, created_at
			)
			SELECT vector_id, source_id, 'message', message_id, NULL,
				source_fingerprint, ordinal, content, content, created_at
			FROM semantic_chunks_v1;

			CREATE TABLE semantic_attachment_versions (
				attachment_id TEXT PRIMARY KEY,
				message_id TEXT NOT NULL,
				version INTEGER NOT NULL CHECK(version > 0),
				FOREIGN KEY(attachment_id) REFERENCES attachments(id) ON DELETE CASCADE,
				FOREIGN KEY(message_id) REFERENCES emails(id) ON DELETE CASCADE
			);
			INSERT INTO semantic_attachment_versions(attachment_id, message_id, version)
			SELECT id, email_id, 1 FROM attachments;

			CREATE TABLE semantic_attachment_extractions (
				attachment_id TEXT PRIMARY KEY,
				message_id TEXT NOT NULL,
				attachment_version INTEGER NOT NULL CHECK(attachment_version > 0),
				filename TEXT NOT NULL,
				mimetype TEXT NOT NULL,
				declared_size INTEGER NOT NULL CHECK(declared_size >= 0),
				content_id TEXT,
				disposition TEXT,
				state TEXT NOT NULL CHECK(state IN ('pending', 'processing', 'ready', 'unsupported', 'failed')),
				attempt_count INTEGER NOT NULL DEFAULT 0 CHECK(attempt_count >= 0),
				next_attempt_at INTEGER NOT NULL,
				lease_token TEXT,
				lease_expires_at INTEGER,
				byte_sha256 TEXT,
				r2_version TEXT,
				r2_etag TEXT,
				actual_size INTEGER CHECK(actual_size IS NULL OR actual_size >= 0),
				last_error_code TEXT,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL,
				FOREIGN KEY(attachment_id) REFERENCES attachments(id) ON DELETE CASCADE,
				FOREIGN KEY(message_id) REFERENCES emails(id) ON DELETE CASCADE
			);
			CREATE INDEX idx_semantic_attachment_extractions_due
				ON semantic_attachment_extractions(state, next_attempt_at, attachment_id);

			DROP TABLE semantic_chunks_v1;
			DROP TABLE semantic_sources_v1;
			DROP TABLE semantic_projection_state_v1;

			CREATE VIRTUAL TABLE semantic_chunks_fts USING fts5(
				vector_id UNINDEXED,
				content,
				tokenize = 'unicode61 remove_diacritics 2'
			);
			INSERT INTO semantic_chunks_fts(vector_id, content)
			SELECT vector_id, content FROM semantic_chunks;

			CREATE INDEX idx_semantic_chunks_message
				ON semantic_chunks(message_id, source_type, attachment_id, ordinal);
			CREATE UNIQUE INDEX idx_semantic_sources_message_unique
				ON semantic_sources(message_id) WHERE source_type = 'message';
			CREATE UNIQUE INDEX idx_semantic_sources_attachment_unique
				ON semantic_sources(message_id, attachment_id) WHERE source_type = 'attachment';

			CREATE TRIGGER semantic_sources_attachment_pair_insert
			BEFORE INSERT ON semantic_sources
			WHEN NEW.source_type = 'attachment' AND NOT EXISTS (
				SELECT 1 FROM attachments
				WHERE id = NEW.attachment_id AND email_id = NEW.message_id
			)
			BEGIN
				SELECT RAISE(ABORT, 'semantic attachment ownership mismatch');
			END;
			CREATE TRIGGER semantic_sources_attachment_pair_update
			BEFORE UPDATE OF source_type, message_id, attachment_id ON semantic_sources
			WHEN NEW.source_type = 'attachment' AND NOT EXISTS (
				SELECT 1 FROM attachments
				WHERE id = NEW.attachment_id AND email_id = NEW.message_id
			)
			BEGIN
				SELECT RAISE(ABORT, 'semantic attachment ownership mismatch');
			END;
			CREATE TRIGGER semantic_sources_identity_immutable
			BEFORE UPDATE OF source_id, source_type, message_id, attachment_id,
			 attachment_filename, extraction_version, attachment_policy_version,
			 attachment_chunk_version, source_fingerprint, source_sequence
			ON semantic_sources
			BEGIN
				SELECT RAISE(ABORT, 'semantic source identity is immutable');
			END;
			CREATE TRIGGER semantic_chunks_source_guard
			BEFORE INSERT ON semantic_chunks
			WHEN NOT EXISTS (
				SELECT 1 FROM semantic_sources
				WHERE source_id = NEW.source_id
				  AND source_type = NEW.source_type
				  AND message_id = NEW.message_id
				  AND attachment_id IS NEW.attachment_id
				  AND source_fingerprint = NEW.source_fingerprint
			)
			BEGIN
				SELECT RAISE(ABORT, 'semantic chunk source mismatch');
			END;
			CREATE TRIGGER semantic_chunks_immutable
			BEFORE UPDATE ON semantic_chunks
			BEGIN
				SELECT RAISE(ABORT, 'semantic chunks are immutable');
			END;
			CREATE TRIGGER semantic_attachment_versions_pair_insert
			BEFORE INSERT ON semantic_attachment_versions
			WHEN NOT EXISTS (
				SELECT 1 FROM attachments
				WHERE id = NEW.attachment_id AND email_id = NEW.message_id
			)
			BEGIN
				SELECT RAISE(ABORT, 'semantic attachment version ownership mismatch');
			END;
			CREATE TRIGGER semantic_attachment_versions_pair_update
			BEFORE UPDATE OF attachment_id, message_id ON semantic_attachment_versions
			WHEN NOT EXISTS (
				SELECT 1 FROM attachments
				WHERE id = NEW.attachment_id AND email_id = NEW.message_id
			)
			BEGIN
				SELECT RAISE(ABORT, 'semantic attachment version ownership mismatch');
			END;
			CREATE TRIGGER semantic_attachment_extractions_pair_insert
			BEFORE INSERT ON semantic_attachment_extractions
			WHEN NOT EXISTS (
				SELECT 1 FROM attachments
				WHERE id = NEW.attachment_id AND email_id = NEW.message_id
			)
			BEGIN
				SELECT RAISE(ABORT, 'semantic attachment extraction ownership mismatch');
			END;
			CREATE TRIGGER semantic_attachment_extractions_pair_update
			BEFORE UPDATE OF attachment_id, message_id ON semantic_attachment_extractions
			WHEN NOT EXISTS (
				SELECT 1 FROM attachments
				WHERE id = NEW.attachment_id AND email_id = NEW.message_id
			)
			BEGIN
				SELECT RAISE(ABORT, 'semantic attachment extraction ownership mismatch');
			END;

			CREATE TRIGGER semantic_chunks_fts_insert AFTER INSERT ON semantic_chunks BEGIN
				INSERT INTO semantic_chunks_fts(vector_id, content)
				VALUES (NEW.vector_id, NEW.content);
			END;
			CREATE TRIGGER semantic_chunks_fts_delete BEFORE DELETE ON semantic_chunks BEGIN
				DELETE FROM semantic_chunks_fts WHERE vector_id = OLD.vector_id;
			END;
			CREATE TRIGGER semantic_chunks_enqueue_upsert AFTER INSERT ON semantic_chunks BEGIN
				INSERT INTO semantic_index_jobs(
					vector_id, operation, state, attempt_count, next_attempt_at,
					lease_token, lease_expires_at, submitted_at, mutation_id, last_error_code,
					created_at, updated_at
				) VALUES (
					NEW.vector_id, 'upsert', 'pending', 0, 0,
					NULL, NULL, NULL, NULL, NULL,
					strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
					strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
				)
				ON CONFLICT(vector_id) DO UPDATE SET
					operation = 'upsert', state = 'pending', attempt_count = 0,
					next_attempt_at = 0, lease_token = NULL, lease_expires_at = NULL,
					submitted_at = NULL, mutation_id = NULL, last_error_code = NULL,
					updated_at = excluded.updated_at;
			END;
			CREATE TRIGGER semantic_chunks_enqueue_delete BEFORE DELETE ON semantic_chunks BEGIN
				INSERT INTO semantic_index_jobs(
					vector_id, operation, state, attempt_count, next_attempt_at,
					lease_token, lease_expires_at, submitted_at, mutation_id, last_error_code,
					created_at, updated_at
				) VALUES (
					OLD.vector_id, 'delete', 'pending', 0, 0,
					NULL, NULL, NULL, NULL, NULL,
					strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
					strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
				)
				ON CONFLICT(vector_id) DO UPDATE SET
					operation = 'delete', state = 'pending', attempt_count = 0,
					next_attempt_at = 0, lease_token = NULL, lease_expires_at = NULL,
					submitted_at = NULL, mutation_id = NULL, last_error_code = NULL,
					updated_at = excluded.updated_at;
			END;

			CREATE TRIGGER semantic_attachment_version_insert AFTER INSERT ON attachments BEGIN
				INSERT INTO semantic_attachment_versions(attachment_id, message_id, version)
				VALUES (NEW.id, NEW.email_id, 1);
			END;
			CREATE TRIGGER semantic_attachment_version_update
			AFTER UPDATE OF email_id, filename, mimetype, size, content_id, disposition ON attachments
			WHEN OLD.email_id IS NOT NEW.email_id
			  OR OLD.filename IS NOT NEW.filename
			  OR OLD.mimetype IS NOT NEW.mimetype
			  OR OLD.size IS NOT NEW.size
			  OR OLD.content_id IS NOT NEW.content_id
			  OR OLD.disposition IS NOT NEW.disposition
			BEGIN
				UPDATE semantic_attachment_versions
				SET message_id = NEW.email_id, version = version + 1
				WHERE attachment_id = NEW.id;
				DELETE FROM semantic_sources
				WHERE source_type = 'attachment' AND attachment_id = NEW.id;
				DELETE FROM semantic_attachment_extractions WHERE attachment_id = NEW.id;
			END;

			CREATE TRIGGER semantic_sources_invalidate_on_message_content_change
			AFTER UPDATE OF subject, sender, recipient, cc, bcc, date, body ON emails
			WHEN OLD.subject IS NOT NEW.subject
			  OR OLD.sender IS NOT NEW.sender
			  OR OLD.recipient IS NOT NEW.recipient
			  OR OLD.cc IS NOT NEW.cc
			  OR OLD.bcc IS NOT NEW.bcc
			  OR OLD.date IS NOT NEW.date
			  OR OLD.body IS NOT NEW.body
			BEGIN
				DELETE FROM semantic_sources
				WHERE source_type = 'message' AND message_id = NEW.id;
			END;
			CREATE TRIGGER semantic_sources_invalidate_on_excluded_folder
			AFTER UPDATE OF folder_id ON emails
			WHEN OLD.folder_id IS NOT NEW.folder_id
			 AND NEW.folder_id IN ('draft', 'outbox', 'trash', 'spam', '_cancelled_outbound')
			BEGIN
				DELETE FROM semantic_sources WHERE message_id = NEW.id;
				DELETE FROM semantic_attachment_extractions WHERE message_id = NEW.id;
			END;
			CREATE TRIGGER semantic_sources_track_eligible_folder
			AFTER UPDATE OF folder_id ON emails
			WHEN OLD.folder_id IS NOT NEW.folder_id
			 AND NEW.folder_id NOT IN ('draft', 'outbox', 'trash', 'spam', '_cancelled_outbound')
			BEGIN
				UPDATE semantic_sources SET folder_id = NEW.folder_id,
					updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
				WHERE message_id = NEW.id;
			END;
		`),
  },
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
		{
		name: "44_add_conversation_summaries_and_search_index",
		sql: txn(`
			ALTER TABLE emails ADD COLUMN category TEXT NOT NULL DEFAULT 'people'
				CHECK(category IN ('people', 'updates'));
			UPDATE emails SET category = 'updates' WHERE ${UPDATES_SIGNAL_SQL("emails")};
			CREATE INDEX idx_emails_message_id ON emails(message_id);
			CREATE TABLE inbound_duplicate_deliveries (
				ingress_id TEXT PRIMARY KEY,
				email_id TEXT NOT NULL,
				received_at TEXT NOT NULL
			);
			CREATE INDEX idx_emails_conversation ON emails(${CONVERSATION_KEY}, folder_id, date);
			CREATE INDEX idx_emails_folder_unread ON emails(folder_id, read);

			CREATE TABLE conversations (
				id TEXT PRIMARY KEY,
				message_count INTEGER NOT NULL,
				unread_count INTEGER NOT NULL,
				read_count INTEGER NOT NULL,
				latest_at TEXT NOT NULL,
				latest_email_id TEXT NOT NULL,
				latest_folder_id TEXT NOT NULL,
				category TEXT NOT NULL CHECK(category IN ('people', 'updates')),
				ai_label TEXT CHECK(ai_label IS NULL OR ai_label IN ('needs_reply', 'waiting', 'fyi')),
				ai_label_at TEXT,
				follow_up_dismissed_at TEXT
			) WITHOUT ROWID;
			CREATE INDEX idx_conversations_follow_up ON conversations(latest_folder_id, latest_at);

			CREATE TABLE conversation_folders (
				conversation_id TEXT NOT NULL,
				folder_id TEXT NOT NULL,
				latest_at TEXT NOT NULL,
				latest_email_id TEXT NOT NULL,
				message_count INTEGER NOT NULL,
				unread_count INTEGER NOT NULL,
				category TEXT NOT NULL,
				PRIMARY KEY (conversation_id, folder_id)
			) WITHOUT ROWID;
			CREATE INDEX idx_conversation_folders_list
				ON conversation_folders(folder_id, latest_at DESC, conversation_id);
			CREATE INDEX idx_conversation_folders_category
				ON conversation_folders(folder_id, category, latest_at DESC, conversation_id);

			INSERT INTO conversation_folders (conversation_id, folder_id, latest_at, latest_email_id, message_count, unread_count, category)
				SELECT ${CONVERSATION_KEY}, folder_id, MAX(COALESCE(date, '')), id, COUNT(*), SUM(COALESCE(read, 0) = 0), 'people'
				FROM emails WHERE folder_id <> '_cancelled_outbound'
				GROUP BY ${CONVERSATION_KEY}, folder_id;
			INSERT INTO conversations (id, message_count, unread_count, read_count, latest_at, latest_email_id, latest_folder_id, category)
				SELECT ${CONVERSATION_KEY}, COUNT(*), SUM(COALESCE(read, 0) = 0), SUM(COALESCE(read, 0) = 1), MAX(COALESCE(date, '')), id, folder_id,
					CASE WHEN SUM(category = 'people') > 0 THEN 'people' ELSE 'updates' END
				FROM emails WHERE folder_id <> '_cancelled_outbound'
				GROUP BY ${CONVERSATION_KEY};
			UPDATE conversation_folders SET category = 'updates'
				WHERE conversation_id IN (SELECT id FROM conversations WHERE category = 'updates');

			CREATE TRIGGER emails_conversation_insert AFTER INSERT ON emails BEGIN
				UPDATE emails SET category = 'updates' WHERE id = NEW.id AND ${UPDATES_SIGNAL_SQL("NEW")};
				${RECOMPUTE_CONVERSATION_SQL("COALESCE(NEW.thread_id, NEW.id)")}
			END;
			CREATE TRIGGER emails_conversation_delete AFTER DELETE ON emails BEGIN
				${RECOMPUTE_CONVERSATION_SQL("COALESCE(OLD.thread_id, OLD.id)")}
			END;
			CREATE TRIGGER emails_conversation_update
			AFTER UPDATE OF folder_id, read, date, thread_id, category ON emails BEGIN
				${RECOMPUTE_CONVERSATION_SQL("COALESCE(NEW.thread_id, NEW.id)")}
			END;
			CREATE TRIGGER emails_conversation_rekey
			AFTER UPDATE OF thread_id ON emails
			WHEN COALESCE(OLD.thread_id, OLD.id) <> COALESCE(NEW.thread_id, NEW.id) BEGIN
				${RECOMPUTE_CONVERSATION_SQL("COALESCE(OLD.thread_id, OLD.id)")}
			END;

			CREATE VIRTUAL TABLE emails_fts USING fts5(
				subject, sender, recipients, body, files,
				content = '', contentless_delete = 1,
				tokenize = 'unicode61 remove_diacritics 2'
			);
			CREATE TABLE email_search_docs (
				doc INTEGER PRIMARY KEY,
				email_id TEXT NOT NULL UNIQUE
			);
			INSERT OR IGNORE INTO email_search_docs (doc, email_id)
				SELECT (COALESCE(CAST(strftime('%s', date) AS INTEGER), 0) << 24) | (rowid & 16777215), id
				FROM emails WHERE folder_id <> '_cancelled_outbound';
			INSERT INTO emails_fts (rowid, subject, sender, recipients, body, files)
				SELECT ${SEARCH_COLUMNS_SQL};
			${SEARCH_TRIGGERS_SQL}
			CREATE TRIGGER emails_search_delete AFTER DELETE ON emails BEGIN
				DELETE FROM emails_fts WHERE rowid IN (SELECT doc FROM email_search_docs WHERE email_id = OLD.id);
				DELETE FROM email_search_docs WHERE email_id = OLD.id;
			END;
		`),
	},
	{
		name: "45_add_later_and_alarm_lane_failures",
		sql: txn(`
			CREATE TABLE later (
				conversation_id TEXT PRIMARY KEY,
				until TEXT NOT NULL,
				only_if_no_reply INTEGER NOT NULL DEFAULT 0 CHECK(only_if_no_reply IN (0, 1)),
				state TEXT NOT NULL DEFAULT 'waiting' CHECK(state IN ('waiting', 'due')),
				set_by TEXT,
				set_at TEXT NOT NULL,
				legacy_reminder_id TEXT UNIQUE
			) WITHOUT ROWID;
			CREATE INDEX idx_later_state_until ON later(state, until);
			INSERT INTO later (conversation_id, until, set_at)
				SELECT ${CONVERSATION_KEY}, MIN(snoozed_until), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
				FROM emails WHERE folder_id = 'snoozed' AND snoozed_until IS NOT NULL
				GROUP BY ${CONVERSATION_KEY};

			-- Later and AI labels change what a list shows without touching a
			-- message, so they announce the conversation's latest message.
			CREATE TRIGGER later_changes_insert AFTER INSERT ON later BEGIN
				INSERT INTO mailbox_changes(schema_version, committed_at, resource, entity_id, parent_id, operation)
				SELECT 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'message', latest_email_id, NULL, 'updated'
				FROM conversations WHERE id = NEW.conversation_id;
			END;
			CREATE TRIGGER later_changes_update AFTER UPDATE ON later BEGIN
				INSERT INTO mailbox_changes(schema_version, committed_at, resource, entity_id, parent_id, operation)
				SELECT 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'message', latest_email_id, NULL, 'updated'
				FROM conversations WHERE id = NEW.conversation_id;
			END;
			CREATE TRIGGER later_changes_delete AFTER DELETE ON later BEGIN
				INSERT INTO mailbox_changes(schema_version, committed_at, resource, entity_id, parent_id, operation)
				SELECT 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'message', latest_email_id, NULL, 'updated'
				FROM conversations WHERE id = OLD.conversation_id;
			END;
			CREATE TRIGGER conversation_label_changes
			AFTER UPDATE OF ai_label, follow_up_dismissed_at ON conversations BEGIN
				INSERT INTO mailbox_changes(schema_version, committed_at, resource, entity_id, parent_id, operation)
				VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'message', NEW.latest_email_id, NULL, 'updated');
			END;

			CREATE TABLE alarm_lane_failures (
				lane TEXT PRIMARY KEY,
				failures INTEGER NOT NULL,
				last_error TEXT NOT NULL,
				first_failed_at TEXT NOT NULL,
				last_failed_at TEXT NOT NULL
			) WITHOUT ROWID;

			DROP TABLE follow_up_reply_completion_queue;
		`),
	},
	{
		name: "46_fold_arabic_in_search_index",
		sql: txn(`
			DROP TRIGGER emails_search_insert;
			DROP TRIGGER emails_search_update;
			DROP TRIGGER attachments_search_insert;
			${SEARCH_TRIGGERS_SQL}
			DELETE FROM emails_fts;
			INSERT INTO emails_fts (rowid, subject, sender, recipients, body, files)
				SELECT ${SEARCH_COLUMNS_SQL};
		`),
	},
	{
		name: "47_add_ai_label_queue_and_sent_writing_index",
		sql: txn(`
			-- Live mail (never imports) queues its conversation for an AI label; the alarm drains it.
			CREATE TABLE ai_label_queue (
				conversation_id TEXT PRIMARY KEY,
				email_id TEXT NOT NULL,
				outgoing INTEGER NOT NULL CHECK(outgoing IN (0, 1)),
				attempts INTEGER NOT NULL DEFAULT 0,
				queued_at TEXT NOT NULL
			) WITHOUT ROWID;
			CREATE TRIGGER emails_ai_label_queue AFTER INSERT ON emails
			WHEN NEW.recipient_memory_origin IN ('live_inbound', 'accepted_outbound') BEGIN
				INSERT INTO ai_label_queue (conversation_id, email_id, outgoing, queued_at)
				VALUES (COALESCE(NEW.thread_id, NEW.id), NEW.id, NEW.recipient_memory_origin = 'accepted_outbound', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
				ON CONFLICT(conversation_id) DO UPDATE SET email_id = excluded.email_id, outgoing = excluded.outgoing,
					attempts = 0, queued_at = excluded.queued_at;
			END;
			CREATE INDEX idx_outbound_deliveries_own_sent
				ON outbound_deliveries(actor_id, sent_at DESC, email_id DESC)
				WHERE actor_kind = 'user' AND sent_at IS NOT NULL AND kind != 'bulk';
		`),
	},
	{
		name: "48_backfill_mail_triage",
		sql: txn(`
			DROP TRIGGER emails_conversation_update;
			UPDATE emails SET category = 'updates' WHERE category = 'people' AND ${AUTOMATED_MAIL_SQL("emails")};
			UPDATE conversations AS c SET category = 'updates'
				WHERE NOT EXISTS (
					SELECT 1 FROM emails e WHERE COALESCE(e.thread_id, e.id) = c.id
						AND e.folder_id <> '_cancelled_outbound' AND e.category = 'people'
				);
			UPDATE conversation_folders SET category = 'updates'
				WHERE conversation_id IN (SELECT id FROM conversations WHERE category = 'updates');
			DROP TRIGGER conversation_label_changes;
			UPDATE conversations AS c SET ai_label = (
				SELECT ${HISTORICAL_PEOPLE_LABEL_SQL("e")} FROM emails e WHERE e.id = c.latest_email_id
			) WHERE c.ai_label IS NULL OR c.category = 'updates';
			CREATE TRIGGER conversation_label_changes
			AFTER UPDATE OF ai_label, follow_up_dismissed_at ON conversations BEGIN
				INSERT INTO mailbox_changes(schema_version, committed_at, resource, entity_id, parent_id, operation)
				VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'message', NEW.latest_email_id, NULL, 'updated');
			END;
			CREATE TRIGGER emails_conversation_update
			AFTER UPDATE OF folder_id, read, date, thread_id, category ON emails BEGIN
				${RECOMPUTE_CONVERSATION_SQL("COALESCE(NEW.thread_id, NEW.id)")}
			END;
			DROP TRIGGER emails_conversation_insert;
			CREATE TRIGGER emails_conversation_insert AFTER INSERT ON emails BEGIN
				UPDATE emails SET category = 'updates' WHERE id = NEW.id AND ${AUTOMATED_MAIL_SQL("NEW")};
				${RECOMPUTE_CONVERSATION_SQL("COALESCE(NEW.thread_id, NEW.id)")}
				UPDATE conversations SET ai_label = (
					SELECT ${HISTORICAL_PEOPLE_LABEL_SQL("e")} FROM emails e WHERE e.id = NEW.id
				) WHERE latest_email_id = NEW.id AND
					(NEW.recipient_memory_origin = 'admin_import' OR category = 'updates');
			END;
		`),
	},

	{
		name: "49_reconcile_triage_and_quarantine_suspicious",
		sql: txn(`
			INSERT OR IGNORE INTO folders (id, name, is_deletable) VALUES ('suspicious', 'Suspicious', 0);
			UPDATE emails SET folder_id = 'suspicious', category = 'updates'
			WHERE folder_id = 'inbox'
				AND (
					lower(COALESCE(subject, '')) GLOB 'facebook notification:*'
					OR lower(COALESCE(subject, '')) GLOB 'review update for your whatsapp*'
					OR lower(COALESCE(subject, '')) GLOB '*meta verified*blue badge*'
				)
				AND NOT EXISTS (
					SELECT 1 FROM (SELECT lower(substr(emails.sender, instr(emails.sender, '@') + 1)) AS domain)
					WHERE domain IN ('facebookmail.com', 'facebook.com', 'meta.com', 'whatsapp.com', 'whatsapp.net')
						OR domain GLOB '*.facebookmail.com' OR domain GLOB '*.facebook.com'
						OR domain GLOB '*.meta.com' OR domain GLOB '*.whatsapp.com' OR domain GLOB '*.whatsapp.net'
				);
			UPDATE emails SET category = 'updates'
			WHERE category = 'people' AND folder_id NOT IN ('sent', 'draft', 'outbox', '_cancelled_outbound')
				AND (
					lower(COALESCE(subject, '')) GLOB 'please verify your *'
					OR lower(COALESCE(sender, '')) GLOB '*@grafana.com'
					OR lower(COALESCE(subject, '')) GLOB 'legal notice*'
					OR COALESCE(subject, '') LIKE 'إشعار قانوني%'
					OR COALESCE(subject, '') LIKE 'إنذار قانوني%'
				);
			ALTER TABLE conversations ADD COLUMN ai_label_email_id TEXT;
			DROP TRIGGER conversation_label_changes;
			UPDATE conversations AS c SET ai_label_email_id = (${latestForTriage("c.id")});
			UPDATE conversations AS c SET ai_label = (
				SELECT ${HISTORICAL_PEOPLE_LABEL_SQL("e")} FROM emails e WHERE e.id = c.ai_label_email_id
			);
			CREATE TRIGGER conversation_label_changes AFTER UPDATE OF ai_label, follow_up_dismissed_at ON conversations
			WHEN NEW.ai_label IS NOT OLD.ai_label OR NEW.follow_up_dismissed_at IS NOT OLD.follow_up_dismissed_at BEGIN
				INSERT INTO mailbox_changes(schema_version, committed_at, resource, entity_id, parent_id, operation)
				VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'message', NEW.latest_email_id, NULL, 'updated');
			END;
			CREATE TRIGGER conversation_triage_insert AFTER INSERT ON conversations BEGIN
				${reconcileTriage("NEW.id")}
			END;
			CREATE TRIGGER conversation_triage_update AFTER UPDATE OF latest_email_id, latest_folder_id, category, message_count ON conversations BEGIN
				${reconcileTriage("NEW.id")}
			END;
			CREATE INDEX idx_follow_up_sent ON conversation_folders(latest_at DESC, conversation_id) WHERE folder_id = 'sent';
			CREATE INDEX idx_follow_up_sender_identity ON emails(sender COLLATE NOCASE, date DESC) WHERE sender_name IS NOT NULL;
		`),
	},

	{
		name: "50_classify_existing_inbox",
		sql: txn(`
			CREATE TRIGGER conversation_inbox_category AFTER INSERT ON conversation_folders
			WHEN NEW.folder_id = 'inbox' BEGIN
				UPDATE conversation_folders SET category = COALESCE(
					(SELECT category FROM emails WHERE id = NEW.latest_email_id), NEW.category)
				WHERE conversation_id = NEW.conversation_id AND folder_id = 'inbox';
			END;
		`),
		after(sql) {
			const rows = [...sql.exec<{ id: string; sender: string | null; sender_name: string | null; subject: string | null; raw_headers: string | null; category: string }>(
				"SELECT id, sender, sender_name, subject, raw_headers, category FROM emails WHERE folder_id IN ('inbox', 'suspicious')",
			)];
			for (const row of rows) {
				const mail = { sender: row.sender ?? "", senderName: row.sender_name ?? undefined, subject: row.subject ?? "", rawHeaders: row.raw_headers };
				const classification = classifyMessage(mail);
				if (classification.authenticity === "lookalike") {
					sql.exec("UPDATE emails SET folder_id = 'suspicious', category = 'updates' WHERE id = ? AND folder_id = 'inbox'", row.id);
				} else if (row.category === "people" && classification.kind !== "person") {
					sql.exec("UPDATE emails SET category = 'updates' WHERE id = ?", row.id);
				}
			}
			sql.exec(`UPDATE conversation_folders SET category = COALESCE(
				(SELECT category FROM emails WHERE id = latest_email_id), category) WHERE folder_id = 'inbox'`);
			sql.exec(`UPDATE conversations SET ai_label = NULL WHERE ai_label IS NOT NULL AND EXISTS (
				SELECT 1 FROM emails e WHERE e.id = ai_label_email_id AND e.category = 'updates'
			)`);
		},
	},


	{
		name: "51_inbox_conversation_activity",
		sql: txn(`
			CREATE TRIGGER conversation_inbox_activity AFTER INSERT ON conversation_folders
			WHEN NEW.folder_id = 'inbox' BEGIN
				UPDATE conversation_folders SET latest_at = MAX(NEW.latest_at, COALESCE((
					SELECT MAX(COALESCE(date, '')) FROM emails
					WHERE COALESCE(thread_id, id) = NEW.conversation_id
						AND folder_id NOT IN ('draft', 'outbox', '_cancelled_outbound', 'trash', 'spam', 'suspicious')
				), '')) WHERE conversation_id = NEW.conversation_id AND folder_id = 'inbox';
			END;
			UPDATE conversation_folders AS f SET latest_at = MAX(f.latest_at, COALESCE((
				SELECT MAX(COALESCE(e.date, '')) FROM emails e
				WHERE COALESCE(e.thread_id, e.id) = +f.conversation_id
					AND e.folder_id NOT IN ('draft', 'outbox', '_cancelled_outbound', 'trash', 'spam', 'suspicious')
			), '')) WHERE f.folder_id = 'inbox';
		`),
	},

	{
		name: "52_reconcile_ses_thread_aliases",
		sql: `CREATE INDEX idx_emails_ses_references ON emails (in_reply_to)
			WHERE in_reply_to LIKE '%@%.amazonses.com';`,
		after(sql) {
			const replies = sql.exec<{ thread: string; in_reply_to: string; sender: string; recipient: string }>(
				`SELECT COALESCE(thread_id, id) AS thread, in_reply_to, sender, recipient
				 FROM emails WHERE folder_id NOT IN ('sent', 'draft', 'outbox', 'spam', 'suspicious')
				 AND in_reply_to LIKE '%@%.amazonses.com'`,
			);
			const candidates = new Map<string, Set<string>>();
			for (const reply of replies) {
				const alias = sesProviderMessageId(reply.in_reply_to.replace(/^<|>$/g, ""));
				if (!alias) continue;
				const rows = [...sql.exec<{ id: string }>(`SELECT parent.id FROM emails parent
					WHERE parent.message_id = ? AND parent.folder_id = 'sent'
						AND parent.recipient = ? COLLATE NOCASE AND parent.sender = ? COLLATE NOCASE
						AND COALESCE(parent.thread_id, parent.id) <> ?
						AND NOT EXISTS (SELECT 1 FROM emails related WHERE related.id <> parent.id
							AND COALESCE(related.thread_id, related.id) = COALESCE(parent.thread_id, parent.id))`,
					alias, reply.sender, reply.recipient, reply.thread)];
				if (rows.length !== 1) continue;
				const id = rows[0]!.id;
				const threads = candidates.get(id) ?? new Set<string>();
				threads.add(reply.thread);
				candidates.set(id, threads);
			}
			for (const [id, threads] of candidates) {
				if (threads.size !== 1) continue;
				const thread = [...threads][0]!;
				sql.exec("UPDATE emails SET thread_id = ? WHERE id = ?", thread, id);
				sql.exec(reconcileTriage("?1"), thread);
			}
		},
	},
	{
		name: "53_reclassify_machine_people_mail",
		sql: `CREATE INDEX idx_emails_follow_up_incoming ON emails (date, sender)
			WHERE folder_id NOT IN ('sent', 'draft', 'outbox', 'spam', 'suspicious', '_cancelled_outbound');`,
		after(sql) {
			const rows = [...sql.exec<{ id: string; sender: string | null; sender_name: string | null; subject: string | null; raw_headers: string | null }>(
				`SELECT id, sender, sender_name, subject, raw_headers FROM emails
				 WHERE folder_id NOT IN ('sent', 'draft', 'outbox') AND category = 'people'`,
			)];
			for (const row of rows) {
				if (classifyMessage({ sender: row.sender ?? "", senderName: row.sender_name ?? undefined,
					subject: row.subject ?? "", rawHeaders: row.raw_headers }).kind !== "person") {
					sql.exec("UPDATE emails SET category = 'updates' WHERE id = ?", row.id);
				}
			}
			sql.exec(`UPDATE conversations SET ai_label = NULL WHERE ai_label IS NOT NULL AND EXISTS (
				SELECT 1 FROM emails e WHERE e.id = ai_label_email_id AND e.category = 'updates'
			)`);
		},
	},

	...oneListMigrations,
	{
		// emails_conversation_insert ends by updating the conversation whose latest message is the new one; without
		// this index every new message read every conversation, and a campaign adds one conversation per recipient.
		name: "55_index_conversation_latest_email",
		sql: txn(`CREATE INDEX IF NOT EXISTS idx_conversations_latest_email ON conversations(latest_email_id);`),
	},
	...preparedReplyMigrations,
	...conversationStateMigrations,
	...messageUnderstandingMigrations(RECOMPUTE_CONVERSATION_SQL),
	...conversationListMigrations,
	...operationMigrations,
];
