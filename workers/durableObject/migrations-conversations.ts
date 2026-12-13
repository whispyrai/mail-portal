// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0


import { classifyMessage } from "../lib/classify-message.ts";
import { sesProviderMessageId } from "../lib/thread-reference.ts";
import { txn, type Migration } from "./migrations-runner.ts";
import { latestForTriage, reconcileTriage, CONVERSATION_KEY, UPDATES_SIGNAL_SQL, AUTOMATED_MAIL_SQL, HISTORICAL_PEOPLE_LABEL_SQL, RECOMPUTE_CONVERSATION_SQL, SEARCH_COLUMNS_SQL, SEARCH_TRIGGERS_SQL } from "./migrations-sql.ts";

/** Mailbox migrations 44–55: conversation summaries, search index, triage and classification of existing mail. */
export const conversationMigrations: Migration[] = [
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
];
