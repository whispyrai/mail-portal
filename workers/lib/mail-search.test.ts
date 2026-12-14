import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mailboxMigrations } from "../durableObject/migrations.ts";
import { applySqliteMigrations, fileConversations, sqlStorage } from "../testing/sqlite-migrations.test.ts";
import { apply } from "../durableObject/commands.ts";
import { buildMailSearchPlan, searchSnippet } from "./mail-search.ts";
import { SearchQueryError } from "../../shared/mail-search.ts";

// The real migrated mailbox schema, like list-projection.test.ts: a hand-rolled
// stand-in silently drifts from it, and a projection can then select a column
// that does not exist in production without a single test noticing.
const EMAIL_COLUMNS =
	"id, folder_id, subject, sender, recipient, cc, bcc, date, read, " +
	"body, in_reply_to, email_references, thread_id";

function database() {
	const db = new DatabaseSync(":memory:");
	applySqliteMigrations(db, mailboxMigrations);
	db.exec(
		`INSERT OR REPLACE INTO folders (id, name) VALUES ('inbox', 'Inbox'), ('_cancelled_outbound', 'Retired');`,
	);
	return db;
}

function run(db: DatabaseSync, input: Parameters<typeof buildMailSearchPlan>[0]) {
	const plan = buildMailSearchPlan(input);
	return {
		rows: (db.prepare(plan.dataSql).all(...plan.dataParams) as Array<Record<string, unknown>>)
			.map((row) => ({ ...row, snippet: searchSnippet(String(row.snippet ?? ""), plan.needles) })),
		count: db.prepare(plan.countSql).get(...plan.countParams) as { total: number },
	};
}

test("mail search ANDs free-text terms across mail fields and attachment filenames", () => {
	const db = database();
	db.exec(`
		INSERT INTO emails (${EMAIL_COLUMNS}) VALUES
			('both', 'inbox', 'Renewal ready', 'alice@example.com', 'team@example.com', NULL, NULL,
			 '2026-07-10T10:00:00.000Z', 0, 'Please review the final package', NULL, NULL, 't1'),
			('one', 'inbox', 'Renewal only', 'bob@example.com', 'team@example.com', NULL, NULL,
			 '2026-07-11T10:00:00.000Z', 0, 'No file here', NULL, NULL, 't2');
		INSERT INTO attachments (id, email_id, filename, mimetype, size)
			VALUES ('a1', 'both', 'signed-proposal.pdf', 'application/pdf', 1024);
		INSERT INTO email_body_objects (id, email_id, part_index, content_type, charset, r2_key, byte_length)
			VALUES ('body-both', 'both', 0, 'text/html', 'utf-8', 'email-bodies/both/0.body', 31);
	`);

	const result = run(db, { terms: ["renewal", "proposal"], page: 1, limit: 25 });
	assert.deepEqual(result.rows.map((row) => row.id), ["both"]);
	assert.equal(result.count.total, 1);
	assert.equal(result.rows[0]?.matched_attachment_filename, "signed-proposal.pdf");
	assert.equal(Number(result.rows[0]?.body_external), 1);
	assert.match(String(result.rows[0]?.snippet), /final package/);
	db.close();
});

test("filename filters return matching mail and an executable total count", () => {
	const db = database();
	db.exec(`
		INSERT INTO emails (${EMAIL_COLUMNS}) VALUES
			('matching', 'inbox', 'Terms', 'alice@example.com', 'team@example.com', NULL, NULL,
			 '2026-07-10T10:00:00.000Z', 0, 'Please review', NULL, NULL, 't1'),
			('other', 'inbox', 'Notes', 'bob@example.com', 'team@example.com', NULL, NULL,
			 '2026-07-11T10:00:00.000Z', 0, 'Unrelated', NULL, NULL, 't2');
		INSERT INTO attachments (id, email_id, filename, mimetype, size) VALUES
			('a1', 'matching', 'signed-terms.pdf', 'application/pdf', 2048),
			('a2', 'other', 'meeting-notes.txt', 'text/plain', 64);
	`);

	const result = run(db, { filename: ["terms.pdf"] });
	assert.deepEqual(result.rows.map((row) => row.id), ["matching"]);
	assert.equal(result.count.total, 1);
	db.close();
});

test("ordinary search executes the complete public 32-token query limit", () => {
	const db = database();
	const terms = Array.from({ length: 32 }, (_, index) => `term${index + 1}`);
	const insert = db.prepare(`INSERT INTO emails (${EMAIL_COLUMNS}) VALUES
		('all-terms', 'inbox', 'Complete query', 'alice@example.com', 'team@example.com', NULL, NULL,
		 '2026-07-10T10:00:00.000Z', 0, ?, NULL, NULL, 't1')`);
	insert.run(terms.join(" "));

	const result = run(db, { terms });
	assert.deepEqual(result.rows.map((row) => row.id), ["all-terms"]);
	assert.equal(result.count.total, 1);
	db.close();
});

test("every text filter folds into one index match, so the full query limit fits the bind budget", () => {
	const terms = Array.from({ length: 32 }, (_, index) => `term${index + 1}`);
	const plan = buildMailSearchPlan({
		terms,
		from: "alice@example.com",
		to: "team@example.com",
		subject: "renewal",
		filename: "proposal",
	});
	assert.equal((plan.countSql.match(/MATCH/g) ?? []).length, 1);
	assert.equal(plan.countParams.length, 1);
});

test("mail search treats repeated structured values as OR and different filters as AND", () => {
	const db = database();
	db.exec(`
		INSERT INTO emails (${EMAIL_COLUMNS}) VALUES
			('alice', 'inbox', 'Renewal', 'alice@example.com', 'team@example.com', NULL, NULL,
			 '2026-07-10T10:00:00.000Z', 0, 'A', NULL, NULL, 't1'),
			('bob', 'inbox', 'Renewal', 'bob@example.com', 'team@example.com', NULL, NULL,
			 '2026-07-09T10:00:00.000Z', 0, 'B', NULL, NULL, 't2'),
			('carol', 'inbox', 'Renewal', 'carol@example.com', 'team@example.com', NULL, NULL,
			 '2026-07-11T10:00:00.000Z', 0, 'C', NULL, NULL, 't3');
	`);
	fileConversations(db, { t2: "done" });
	const result = run(db, {
		from: ["alice", "bob"],
		folder: ["inbox", "done"],
		subject: ["renewal"],
	});
	assert.deepEqual(result.rows.map((row) => row.id), ["alice", "bob"]);
	db.close();
});

test("mail search ranks a subject hit first, then ties by arrival, with stable pagination", () => {
	const db = database();
	db.exec(`
		INSERT INTO emails (${EMAIL_COLUMNS}) VALUES
			('a', 'inbox', 'Status', 'one@example.com', 'team@example.com', NULL, NULL,
			 '2026-07-10T10:00:00.000Z', 0, 'apollo', NULL, NULL, 't1'),
			('b', 'inbox', 'Status', 'two@example.com', 'team@example.com', NULL, NULL,
			 '2026-07-10T10:00:00.000Z', 0, 'apollo', NULL, NULL, 't2'),
			('older-subject', 'inbox', 'Apollo launch', 'three@example.com', 'team@example.com', NULL, NULL,
			 '2026-07-01T10:00:00.000Z', 0, 'details', NULL, NULL, 't3');
	`);
	assert.deepEqual(
		run(db, { terms: ["apollo"] }).rows.map((row) => row.id),
		["older-subject", "b", "a"],
	);
	assert.deepEqual(run(db, { terms: ["apollo"], page: 1, limit: 1 }).rows.map((row) => row.id), ["older-subject"]);
	assert.deepEqual(run(db, { terms: ["apollo"], page: 2, limit: 1 }).rows.map((row) => row.id), ["b"]);
	db.close();
});

test("mail search centers snippets on the first body match and escapes LIKE wildcards", () => {
	const db = database();
	const body = `${"preface ".repeat(30)}100% complete with signed terms${" suffix".repeat(20)}`;
	const insert = db.prepare(`INSERT INTO emails (${EMAIL_COLUMNS}) VALUES
		(?, 'inbox', ?, 'one@example.com', 'team@example.com', NULL, NULL,
		 '2026-07-10T10:00:00.000Z', 0, ?, NULL, NULL, 't1')`);
	insert.run("literal", "Progress", body);
	insert.run("wildcard-trap", "Anything", "This should not match");

	const result = run(db, { terms: ["100%"] });
	assert.deepEqual(result.rows.map((row) => row.id), ["literal"]);
	assert.match(String(result.rows[0]?.snippet), /100% complete/);
	assert.ok(!String(result.rows[0]?.snippet).startsWith("preface preface"));
	db.close();
});

test("a search preview is clean text, never head, style or markup", () => {
	const db = database();
	const body = `<html><head><style>.x{color:red}</style><title>Mailer</title></head><body><p>Hello &amp; welcome.</p><p>${"filler ".repeat(30)}The invoice is attached.</p></body></html>`;
	db.prepare(`INSERT INTO emails (${EMAIL_COLUMNS}) VALUES
		('html', 'inbox', 'Billing', 'one@example.com', 'team@example.com', NULL, NULL,
		 '2026-07-10T10:00:00.000Z', 0, ?, NULL, NULL, 't1')`).run(body);
	const snippet = String(run(db, { terms: ["invoice"] }).rows[0]?.snippet);
	assert.match(snippet, /The invoice is attached\./);
	assert.doesNotMatch(snippet, /[<>{}]|color|Mailer|&amp;/);
	db.close();
});

test("mail search centers on a later term when the first term matches only the subject", () => {
	const db = database();
	const body = `${"opening ".repeat(35)}signed agreement${" closing".repeat(20)}`;
	const insert = db.prepare(`INSERT INTO emails (${EMAIL_COLUMNS}) VALUES
		('message', 'inbox', 'Renewal', 'one@example.com', 'team@example.com', NULL, NULL,
		 '2026-07-10T10:00:00.000Z', 0, ?, NULL, NULL, 't1')`);
	insert.run(body);
	const result = run(db, { terms: ["renewal", "signed agreement"] });
	assert.match(String(result.rows[0]?.snippet), /signed agreement/);
	assert.ok(!String(result.rows[0]?.snippet).startsWith("opening opening"));
	db.close();
});

test("explicit sort keeps the selected column and deterministic id tie-break", () => {
	const plan = buildMailSearchPlan({
		terms: ["renewal"],
		sortColumn: "sender",
		sortDirection: "ASC",
	});
	assert.match(plan.dataSql, /ORDER BY e\.sender ASC, e\.id ASC/);
});

test("authoritative planning rejects oversized structured input instead of truncating it", () => {
	assert.throws(
		() => buildMailSearchPlan({ from: Array.from({ length: 9 }, (_, index) => `user-${index}`) }),
		SearchQueryError,
	);
	assert.throws(
		() => buildMailSearchPlan({ filename: "x".repeat(201) }),
		SearchQueryError,
	);
});

test("long values and punctuation-only values plan without a pattern limit", () => {
	const db = database();
	db.exec(`
		INSERT INTO emails (${EMAIL_COLUMNS}) VALUES
			('long', 'inbox', 'Note', 'one@example.com', 'team@example.com', NULL, NULL,
			 '2026-07-10T10:00:00.000Z', 0, '${"a".repeat(120)} tail', NULL, NULL, 't1');
	`);
	assert.deepEqual(run(db, { terms: ["a".repeat(120)] }).rows.map((row) => row.id), ["long"]);
	assert.deepEqual(run(db, { terms: ["%%%"] }).rows, []);
	assert.deepEqual(run(db, { from: "€".repeat(40) }).rows, []);
	db.close();
});

test("search rows carry the sender name and attachment flag the shared row renders", () => {
	// Search and Saved View results render the same EmailRow as the folder
	// lists. Omitting these two columns dropped the display name back to the raw
	// address and silently lost every paperclip.
	const db = database();
	db.exec(`
		INSERT INTO emails (id, folder_id, subject, sender, sender_name, recipient, date, body, thread_id)
		VALUES
			('named', 'inbox', 'Renewal ready', 'no-reply@shop.example', 'Shop Notifications',
			 'team@example.com', '2026-07-10T10:00:00.000Z', 'Renewal package attached', 't1'),
			('bare', 'inbox', 'Renewal notes', 'sam@acme.example', NULL,
			 'team@example.com', '2026-07-11T10:00:00.000Z', 'Renewal follow up', 't2'),
			('blank', 'inbox', 'Renewal draft', 'ops@acme.example', '   ',
			 'team@example.com', '2026-07-12T10:00:00.000Z', 'Renewal draft body', 't3');
		INSERT INTO attachments (id, email_id, filename, mimetype, size)
			VALUES ('a1', 'named', 'invoice.pdf', 'application/pdf', 1024);
	`);

	const rows = new Map(
		run(db, { terms: ["renewal"] }).rows.map((row) => [String(row.id), row]),
	);
	assert.equal(rows.size, 3);
	assert.equal(rows.get("named")?.sender_name, "Shop Notifications");
	assert.equal(Number(rows.get("named")?.has_attachments), 1);
	// A missing or whitespace-only name still has to reach the row, which falls
	// back to the address itself.
	assert.equal(rows.get("bare")?.sender_name, null);
	assert.equal(Number(rows.get("bare")?.has_attachments), 0);
	assert.equal(rows.get("blank")?.sender_name, "   ");
	assert.equal(Number(rows.get("blank")?.has_attachments), 0);
	db.close();
});

test("attachment presence is per message, not per thread", () => {
	const db = database();
	db.exec(`
		INSERT INTO emails (id, folder_id, subject, sender, recipient, date, body, thread_id)
		VALUES
			('carrier', 'inbox', 'Renewal', 'a@example.com', 'team@example.com',
			 '2026-07-10T10:00:00.000Z', 'Renewal one', 'shared'),
			('sibling', 'inbox', 'Renewal', 'b@example.com', 'team@example.com',
			 '2026-07-11T10:00:00.000Z', 'Renewal two', 'shared');
		INSERT INTO attachments (id, email_id, filename, mimetype, size)
			VALUES ('a1', 'carrier', 'terms.pdf', 'application/pdf', 512);
	`);
	const rows = new Map(
		run(db, { terms: ["renewal"] }).rows.map((row) => [String(row.id), row]),
	);
	assert.equal(Number(rows.get("carrier")?.has_attachments), 1);
	assert.equal(Number(rows.get("sibling")?.has_attachments), 0);
	db.close();
});

test("Arabic search folds letter forms and finds a word behind its article and particles", () => {
	const db = database();
	db.exec(`
		INSERT INTO emails (${EMAIL_COLUMNS}) VALUES
			('cairo', 'inbox', 'زيارة الموقع', 'mona@brand.example', 'team@example.com', NULL, NULL,
			 '2026-07-10T10:00:00.000Z', 0, '<p>نلتقي بالقاهرة يوم الأحد</p>', NULL, NULL, 'a1'),
			('admin', 'inbox', 'العاصمة الإدارية', 'omar@brand.example', 'team@example.com', NULL, NULL,
			 '2026-07-09T10:00:00.000Z', 0, 'تسليمات جديدة', NULL, NULL, 'a2');
	`);
	const ids = (query: string) => run(db, { query }).rows.map((row) => row.id);
	assert.deepEqual(ids("القاهرة"), ["cairo"]);
	assert.deepEqual(ids("القاهره"), ["cairo"]);
	assert.deepEqual(ids("زياره"), ["cairo"]);
	assert.deepEqual(ids("الادارية"), ["admin"]);
	assert.deepEqual(ids('"العاصمة الإدارية"'), ["admin"]);
	assert.deepEqual(ids("subject:الإدارية"), ["admin"]);
});

test("conversation search groups before paginating and excludes Spam from its default scope", () => {
	const db = database();
	db.exec(`INSERT INTO emails (id, thread_id, subject, folder_id, date, sender, recipient) VALUES
		('in', 'one', 'Teams / WhatsApp leads', 'inbox', '2026-07-10T10:00:00Z', 'lead@example.com', 'team@example.com'),
		('out', 'one', 'Re: Teams / WhatsApp leads', 'sent', '2026-07-11T10:00:00Z', 'team@example.com', 'lead@example.com'),
		('draft', 'draft', 'Re: Teams / WhatsApp leads', 'draft', '2026-07-14T10:00:00Z', 'team@example.com', 'lead@example.com'),
		('spam', 'spam', 'Teams / WhatsApp leads', 'inbox', '2026-07-12T10:00:00Z', 'other@example.com', 'team@example.com');`);
	fileConversations(db, { spam: "junk" });
	for (const query of ["Teams / WhatsApp leads", "Re: Teams / WhatsApp leads"]) {
		const result = run(db, { query, groupByConversation: true, excludeSpam: true, limit: 1 });
		assert.equal(result.count.total, 1);
		assert.deepEqual(result.rows.map((row) => row.id), ["out"]);
	}
	db.exec(`INSERT INTO emails (id, folder_id, subject, body, date) VALUES
		('mit', 'inbox', 'Re: MIT KSC 20th anniversary film', '', '2026-07-10T10:00:00Z'),
		('split', 'inbox', 'MIT', 'Here are the anniversary changes', '2026-07-11T10:00:00Z'),
		('bodyonly', 'inbox', 'Latest version', 'MIT anniversary', '2026-07-12T10:00:00Z');`);
	const result = run(db, { terms: ["MIT", "anniversary"], groupByConversation: true, excludeSpam: true });
	assert.deepEqual(result.rows.map((row) => row.id), ["mit", "split", "bodyonly"]);
	assert.deepEqual(result.rows.map((row) => row.search_relevance), [0, 1, 2]);
	db.close();
});

test("migration reconnects a legacy Sent SES message to its real reply before grouping search", () => {
	const db = new DatabaseSync(":memory:");
	const stop = mailboxMigrations.findIndex(({ name }) => name === "52_reconcile_ses_thread_aliases");
	assert.ok(stop >= 0);
	applySqliteMigrations(db, mailboxMigrations.slice(0, stop));
	const provider = "010b01a1979a54e9-c1438ee3-389c-4857-9b69-092a601a6aac-000000";
	const send = db.prepare(`INSERT INTO emails (id, thread_id, subject, folder_id, date, sender, recipient, message_id, in_reply_to)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
	send.run("sent", "sent", "Campaign for Agency", "sent", "2026-07-10T10:00:00Z",
		"author@example.com", "team@example.com", provider, null);
	send.run("received", "reply-thread", "Re: Campaign for Agency", "inbox", "2026-07-10T11:00:00Z",
		"team@example.com", "author@example.com", "recipient@domain.example", `${provider}@eu-west-2.amazonses.com`);
	assert.equal(db.prepare("SELECT COUNT(DISTINCT COALESCE(thread_id, id)) AS n FROM emails").get()?.n, 2);
	applySqliteMigrations(db, mailboxMigrations.slice(stop));
	const result = run(db, { terms: ["Agency"], groupByConversation: true });
	assert.equal(result.count.total, 1);
	assert.equal(result.rows[0]?.thread_id, "reply-thread");
	assert.equal(db.prepare("SELECT COUNT(*) AS n FROM emails WHERE thread_id = 'reply-thread'").get()?.n, 2);
	db.close();
});


test("conversation search prefers a subject with more matching words and keeps quarantine separate", () => {
	const db = database();
	db.exec(`
		INSERT INTO emails (${EMAIL_COLUMNS}) VALUES
			('receipt', 'inbox', 'Vendor receipt', 'payments@example.com', 'team@example.com', NULL, NULL,
			 '2026-08-03T10:00:00.000Z', 0, 'Support payment method', NULL, NULL, 't1'),
			('support', 'inbox', 'Payment method question', 'vendor@example.com', 'team@example.com', NULL, NULL,
			 '2026-08-01T10:00:00.000Z', 0, 'Vendor support', NULL, NULL, 't2'),
			('fake', 'inbox', 'Vendor support payment method', 'fake@example.com', 'team@example.com', NULL, NULL,
			 '2026-08-05T10:00:00.000Z', 0, 'Lookalike', NULL, NULL, 't3');
	`);
	fileConversations(db, { t3: "junk" });
	const search = { query: "Vendor support payment method", groupByConversation: true, excludeSpam: true };
	assert.deepEqual(run(db, search).rows.map(({ id }) => id), ["support", "receipt"]);
	assert.deepEqual(run(db, { ...search, folder: ["junk"] }).rows.map(({ id }) => id), ["fake"]);
	db.close();
});

test("the search words lists had before their rename still find their mail", () => {
	const db = database();
	db.exec(`INSERT INTO emails (${EMAIL_COLUMNS}) VALUES
		('filed', 'inbox', 'Quarterly invoice', 'a@example.com', 'team@example.com', NULL, NULL, '2026-08-01T10:00:00.000Z', 1, 'invoice', NULL, NULL, 'd'),
		('waiting', 'inbox', 'Invoice reminder', 'b@example.com', 'team@example.com', NULL, NULL, '2026-08-02T10:00:00.000Z', 1, 'invoice', NULL, NULL, 'l'),
		('fake', 'inbox', 'Invoice overdue', 'c@example.com', 'team@example.com', NULL, NULL, '2026-08-03T10:00:00.000Z', 1, 'invoice', NULL, NULL, 'j');`);
	fileConversations(db, { d: "done", j: "junk" });
	apply(sqlStorage(db), { actor: { kind: "system" }, command: { kind: "later", until: "2099-01-01T00:00:00.000Z" }, conversationIds: ["l"] });
	const ids = (query: string) => run(db, { query, groupByConversation: true }).rows.map(({ id }) => id);
	for (const [old, now, id] of [["archive", "done", "filed"], ["snoozed", "later", "waiting"], ["spam", "junk", "fake"], ["suspicious", "junk", "fake"]]) {
		assert.deepEqual(ids(`invoice in:${old}`), [id], `in:${old}`);
		assert.deepEqual(ids(`invoice in:${old}`), ids(`invoice in:${now}`), `in:${old} is in:${now}`);
	}
	db.close();
});
