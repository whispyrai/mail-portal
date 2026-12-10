import { learnMailboxSignature } from "./mailbox-signature-settings.ts";
import assert from "node:assert/strict";
import test from "node:test";
import {
	mergeStoredSignature,
	normalizeEffectiveSignature,
	defaultMailboxSignature,
	resolveMailboxSignature,
	parseSignatureUpdate,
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

test("a consistent recent first-name sign-off wins over an older long footer", () => {
	const samples = Array.from({ length: 28 }, (_, i) => ({
		id: String(i), subject: "", recipients: "", body: `Here are the notes for our next meeting.\n\n${i < 8 ? "sam" : "Best regards,\nSam Lee\nThe company"}`,
	}));
	assert.equal(learnMailboxSignature(samples, "sam@example.com"), "sam");
});
