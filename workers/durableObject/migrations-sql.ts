// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0


import { foldArabicSql } from "../../shared/arabic-search.ts";

/** SQL fragments the mailbox migrations share. */
export const latestForTriage = (conversation: string) => `SELECT e.id FROM emails e
	WHERE COALESCE(e.thread_id, e.id) = +${conversation}
		AND e.folder_id NOT IN ('draft', 'outbox', 'trash', 'spam', 'suspicious', '_cancelled_outbound')
	ORDER BY e.date DESC, e.id DESC LIMIT 1`;

export const reconcileTriage = (conversation: string) => `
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


export const CONVERSATION_KEY = "COALESCE(thread_id, id)";

/** Headers and senders that mark machine mail (newsletters, notifications, receipts, auto-replies). */
export const UPDATES_SIGNAL_SQL = (row: string) => `(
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

export const AUTOMATED_MAIL_SQL = (row: string) => {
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

export const HISTORICAL_PEOPLE_LABEL_SQL = (row: string) => `CASE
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
export const RECOMPUTE_CONVERSATION_SQL = (key: string) => `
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
export const SEARCH_COLUMNS_SQL = `d.doc, ${foldArabicSql("COALESCE(e.subject, '')")},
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
export const SEARCH_REINDEX_SQL = (id: string) => `
	DELETE FROM emails_fts WHERE rowid IN (SELECT doc FROM email_search_docs WHERE email_id = ${id});
	DELETE FROM email_search_docs WHERE email_id = ${id};
	INSERT OR IGNORE INTO email_search_docs (doc, email_id)
		SELECT (COALESCE(CAST(strftime('%s', e.date) AS INTEGER), 0) << 24) | (e.rowid & 16777215), e.id
		FROM emails e WHERE e.id = ${id} AND e.folder_id <> '_cancelled_outbound';
	INSERT INTO emails_fts (rowid, subject, sender, recipients, body, files)
		SELECT ${SEARCH_COLUMNS_SQL} WHERE d.email_id = ${id};`;

export const SEARCH_TRIGGERS_SQL = `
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
