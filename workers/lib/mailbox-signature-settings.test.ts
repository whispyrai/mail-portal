import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
	learnMailboxSignature,
	mergeStoredSignature,
	normalizeEffectiveSignature,
	defaultMailboxSignature,
	resolveMailboxSignature,
	parseSignatureUpdate,
	signatureSamplesSql,
} from "./mailbox-signature-settings.ts";

test("effective signatures normalize line endings and safely read legacy HTML as text", () => {
	assert.deepEqual(
		normalizeEffectiveSignature({
			enabled: true,
			html: "<strong>Hello &amp; welcome</strong><br>Team<script>bad()</script>",
		}),
		{ enabled: true, text: "Hello & welcome\nTeam" },
	);
	assert.deepEqual(
		normalizeEffectiveSignature({ enabled: true, text: "One\r\nTwo\rThree" }),
		{ enabled: true, text: "One\nTwo\nThree" },
	);
});

test("signature learning reads authored sent mail, not delegated sends, batches or app-inserted footers", () => {
	const db = new DatabaseSync(":memory:");
	db.exec(`
		CREATE TABLE emails (id TEXT, thread_id TEXT, subject TEXT, recipient TEXT, body TEXT,
			folder_id TEXT, sender TEXT, recipient_memory_origin TEXT, date TEXT);
		CREATE TABLE outbound_deliveries (email_id TEXT, actor_id TEXT, actor_kind TEXT, sent_at TEXT, kind TEXT);
	`);
	const address = "sam@example.com";
	const mail = db.prepare("INSERT INTO emails VALUES (?, NULL, '', '', ?, ?, ?, ?, '2026-01-01')");
	const sent = db.prepare("INSERT INTO outbound_deliveries VALUES (?, ?, 'user', '2026-01-01', ?)");
	mail.run("import", "Manual footer", "sent", address, "admin_import");
	mail.run("foreign", "Manual footer", "sent", "not-sam@example.org", "admin_import");
	mail.run("real", "Manual footer", "sent", address, null);
	mail.run("delegated", "Manual footer", "sent", address, null);
	mail.run("batch", "Manual footer", "sent", address, null);
	mail.run("marked", '<div data-mail-signature="v1">Automated footer</div>', "sent", address, null);
	mail.run("draft", "Manual footer", "draft", address, null);
	sent.run("real", "sam", "single");
	sent.run("delegated", "admin", "single");
	sent.run("batch", "sam", "bulk");
	sent.run("marked", "sam", "single");
	assert.deepEqual(db.prepare(signatureSamplesSql).all(address, "sam").map(({ id }) => id), ["real", "import"]);
	db.close();
});

test("new signature updates are exact, bounded, normalized, and remove legacy HTML", () => {
	assert.deepEqual(parseSignatureUpdate({ enabled: true, text: "One\r\nTwo" }), {
		enabled: true,
		text: "One\nTwo",
	});
	for (const invalid of [
		{ enabled: true, text: "ok", extra: true },
		{ enabled: "true", text: "ok" },
		{ enabled: true, text: "x".repeat(2_001) },
		{ enabled: true },
	]) assert.throws(() => parseSignatureUpdate(invalid), /signature/i);
	assert.deepEqual(
		mergeStoredSignature(
			{ fromName: "Team", signature: { enabled: false, text: "old", html: "<b>old</b>" }, untouched: { yes: true } },
			{ enabled: true, text: "new" },
		),
		{ fromName: "Team", signature: { enabled: true, text: "new" }, untouched: { yes: true } },
	);
});

test("personal defaults use a proper name while shared defaults use the company", () => {
	const input = { address: "hesham@wiserchat.ai", fromName: "hesham mohamed", company: "WiserChat", logoUrl: "https://mail.wiserchat.ai/wiser-apple-touch-icon.png" };
	const fallback = defaultMailboxSignature({ ...input, shared: false });
	assert.deepEqual(fallback, { enabled: true, text: "Best regards,\nHesham Mohamed\nWiserChat", logo: { url: input.logoUrl, alt: "WiserChat logo" } });
	assert.equal(defaultMailboxSignature({ ...input, shared: true }).text, "Best regards,\nWiserChat");
	assert.equal(resolveMailboxSignature({ enabled: false, text: "" }, fallback), fallback);
	assert.deepEqual(resolveMailboxSignature({ enabled: false, text: "Thanks, Hesham" }, fallback), { enabled: true, text: "Thanks, Hesham" });
});

test("a lowercase first-name fragment does not displace a complete signature", () => {
	const samples = Array.from({ length: 31 }, (_, i) => ({
		id: String(i), subject: "", recipients: "", body: `Here are the notes for our next meeting.\n\n${i < 3 ? "sam" : "Best regards,\nSam Lee\nThe company"}`,
	}));
	assert.equal(learnMailboxSignature(samples, "sam@example.com"), "Best regards,\nSam Lee\nThe company");
	assert.match(learnMailboxSignature(samples.slice(5), "sam@example.com"), /Sam Lee/);
});

test("a recent first-name streak does not override the recurring signature across the full sample", () => {
	const samples = Array.from({ length: 28 }, (_, i) => ({
		id: String(i), subject: "", recipients: "", body: `Here are the notes for our next meeting.\n\n${i < 8 ? "sam" : "Best regards,\nSam Lee\nThe company"}`,
	}));
	assert.equal(learnMailboxSignature(samples, "sam@example.com"), "Best regards,\nSam Lee\nThe company");
	assert.equal(learnMailboxSignature(samples.slice(0, 8), "sam@example.com"), "sam");
});

test("the default signs a personal mailbox with its name and a shared one with the company; Settings stay in charge", () => {
	const personal = defaultMailboxSignature({ address: "sam@example.com", fromName: "Sam Lee", shared: false, company: "Brand", logoUrl: "/logo.png" });
	assert.equal(personal.text, "Best regards,\nSam Lee\nBrand");
	assert.equal(personal.logo?.url, "/logo.png");
	assert.equal(defaultMailboxSignature({ address: "hello@example.com", fromName: "Hello", shared: true, company: "Brand", logoUrl: "/logo.png" }).text, "Best regards,\nBrand");
	assert.deepEqual(resolveMailboxSignature({ enabled: true, text: "My own sign-off" }, personal), { enabled: true, text: "My own sign-off" });
});
