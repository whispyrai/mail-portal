import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { htmlToParts, partsBlankCount, textOf } from "../../shared/message-parts.ts";
import { mailboxMigrations } from "./migrations.ts";
import { partsFromLegacyDraft } from "./migrations-message-parts.ts";
import { sqlStorage } from "../testing/sqlite-migrations.test.ts";

// Drafts saved before the message had parts, in every shape the old composer wrote (synthetic): they read back as
// parts and keep every word, image and blank.

const LOGO = '<img data-mail-signature-logo="v1" src="https://mail.example.com/logo.png?a=1&amp;b=2" alt="Example logo" width="48" height="48" style="display:inline-block;width:48px;height:48px;border:0">';
const signature = (inner: string) => `<div data-mail-signature="v1" dir="auto" style="margin-top:1em;text-align:start">${inner}</div>`;
const words = (html: string) => (textOf(html.replace(/<\/(?:p|div|li|blockquote)>/giu, " ")).match(/[\p{L}\p{N}]+/gu) ?? []).sort();

const DRAFTS = {
	english: `<p>Hi Sara,</p><p>The price is EGP 1,200 for 3 &lt; 5 seats.</p><p></p>${signature(`<p>Best regards,<br>Rawan Adel<br>WiserChat<br>${LOGO}</p>`)}<p></p>`,
	arabic: `<p>أهلاً سارة،</p><p>الموعد <mark data-color="#f8d477">[الوقت]</mark> يوم الأحد و <mark data-color="#f8d477">[the address]</mark>.</p>${signature("<p>فريق وايزر شات</p>")}`,
	forward: `<p>See below.</p>${signature("<p>Cheers,<br>Sara</p>")}<div data-mail-forwarded-message="v1"><p>---------- Forwarded message ---------</p><div>From: Adel &lt;adel@example.com&gt;</div>${signature("<p>Adel's own footer</p>")}</div>`,
	reply: `<p>Thanks, done.</p>${signature("<p>Sara</p>")}<blockquote data-mail-quoted-reply="v1" style="border-left:2px solid #999"><p>Can you send it?</p></blockquote>`,
};

test("a legacy signature becomes the sign-off and signature parts, logo kept", () => {
	const parts = htmlToParts(partsFromLegacyDraft(DRAFTS.english));
	assert.equal(parts.signOff?.text, "Best regards,");
	assert.deepEqual(parts.signature, { text: "Rawan Adel\nWiserChat", logo: { url: "https://mail.example.com/logo.png?a=1&b=2", alt: "Example logo" } });
	assert.equal(words(parts.body).join(" "), words("<p>Hi Sara,</p><p>The price is EGP 1,200 for 3 &lt; 5 seats.</p>").join(" "));
});

test("old highlighted blanks become owner blanks, in Arabic and English", () => {
	const parts = htmlToParts(partsFromLegacyDraft(DRAFTS.arabic));
	assert.equal(partsBlankCount(parts), 2);
	assert.doesNotMatch(parts.body, /<mark\b/u);
	assert.equal(parts.signOff, null);
	assert.equal(parts.signature?.text, "فريق وايزر شات");
});

test("a forwarded message is the quoted history; the footer inside it stays the original's", () => {
	const parts = htmlToParts(partsFromLegacyDraft(DRAFTS.forward));
	assert.equal(parts.signOff?.text, "Cheers,");
	assert.equal(parts.signature?.text, "Sara");
	assert.match(parts.quoted?.html ?? "", /Adel's own footer/u);
	assert.match(parts.quoted?.html ?? "", /adel@example\.com/u);
});

test("a reply quote from before replies stopped quoting stays in the body as an ordinary quote", () => {
	const parts = htmlToParts(partsFromLegacyDraft(DRAFTS.reply));
	assert.equal(parts.signature?.text, "Sara");
	assert.match(parts.body, /<blockquote\b[^>]*>[\s\S]*Can you send it\?/u);
	assert.doesNotMatch(parts.body, /data-mail-quoted-reply/u);
});

test("migration 63 rewrites legacy drafts only, keeps every word, and a second run changes nothing", () => {
	const migration = mailboxMigrations.find(({ name }) => name === "63_message_parts");
	assert.ok(migration?.after);
	const database = new DatabaseSync(":memory:");
	database.exec("CREATE TABLE emails (id TEXT PRIMARY KEY, folder_id TEXT, body TEXT)");
	const insert = database.prepare("INSERT INTO emails (id, folder_id, body) VALUES (?, ?, ?)");
	for (const [id, body] of Object.entries(DRAFTS)) insert.run(id, "draft", body);
	insert.run("plain", "draft", "<p>Nothing old here</p>");
	insert.run("sent", "sent", DRAFTS.english);
	const storage = sqlStorage(database);
	migration.after(storage);
	const read = () => Object.fromEntries(database.prepare("SELECT id, body FROM emails").all().map((row) => [row.id, row.body as string]));
	const after = read();
	assert.equal(after.sent, DRAFTS.english, "sent mail is history: untouched");
	assert.equal(after.plain, "<p>Nothing old here</p>");
	for (const [id, body] of Object.entries(DRAFTS)) {
		assert.notEqual(after[id], body, `${id} rewritten`);
		assert.deepEqual(words(after[id]!), words(body), `${id}: every word kept`);
		assert.equal((after[id]!.match(/<img\b/gu) ?? []).length, (body.match(/<img\b/gu) ?? []).length, `${id}: images kept`);
	}
	migration.after(storage);
	assert.deepEqual(read(), after);
	database.close();
});
