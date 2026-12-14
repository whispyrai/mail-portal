import assert from "node:assert/strict";
import test from "node:test";
import { OWNER_BLANK_ATTRIBUTE } from "./owner-blanks.ts";
import { MERGE_FIELD_ATTRIBUTE, renderBulkTemplate } from "./bulk-template.ts";
import {
	EMPTY_PARTS,
	escapeHtml,
	htmlToParts,
	messageMime,
	partsBlankCount,
	partsDirection,
	partsToHtml,
	signatureParts,
	type MessageParts,
} from "./message-parts.ts";

// Parts → saved HTML → parts, and parts → sent MIME → parts, over random synthetic messages in Arabic, English and
// both: every part comes back as it went in, the sent copy reads back as the same parts (Undo send, a sent copy
// opened again), sending twice changes nothing, and the sign-off and signature go out once.

function random(seed: number) {
	let value = seed;
	return () => {
		value = (value + 0x6d2b79f5) | 0;
		let t = Math.imul(value ^ (value >>> 15), 1 | value);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const WORDS = [
	"Thanks", "for the call", "the price is", "on Sunday", "Whispyr", "3 < 5 & 7 > 2", "\"quoted\"", "it's",
	"شكراً", "على الاتصال", "السعر", "يوم الأحد", "وايزر شات", "١٢٣", "+20 10 3455 1333", "sara@example.com",
	"https://example.com/a?b=1&c=2", "50%", "EGP 1,200",
];
const GREETINGS = ["", "Hi Sara,", "Dear Mr. Adel,", "أهلاً سارة،", "مرحباً Ismail،", "Hello أحمد,"];
const CLOSINGS = ["", "Best regards,", "Cheers,", "مع أطيب التحيات،", "تحياتي،"];
const BLOCKS = ["Rawan Adel\nWiserChat", "فريق وايزر شات", "Sara\n\nHead of Sales\n+20 10 0000 0000", "The WiserChat team"];

function randomParts(next: () => number): MessageParts {
	const pick = <T,>(items: readonly T[]) => items[Math.floor(next() * items.length)]!;
	const line = () => Array.from({ length: 1 + Math.floor(next() * 5) }, () => {
		if (next() < 0.12) {
			const label = pick(["the time", "الموعد", "price", "السعر"]);
			return `<span ${OWNER_BLANK_ATTRIBUTE}="${escapeHtml(label)}">${escapeHtml(label)}</span>`;
		}
		return escapeHtml(pick(WORDS));
	}).join(" ");
	const paragraphs = Array.from({ length: Math.floor(next() * 5) }, () => next() < 0.15 ? "<p></p>" : `<p>${line()}</p>`);
	const closing = pick(CLOSINGS);
	const block = next() < 0.8 ? pick(BLOCKS) : "";
	return {
		greeting: pick(GREETINGS),
		body: paragraphs.join(""),
		signOff: closing ? { text: closing, edited: next() < 0.3 } : null,
		signature: block ? { text: block, ...(next() < 0.3 ? { logo: { url: "https://mail.example.com/logo.png?a=1&b=2", alt: "Logo" } } : {}) } : null,
		quoted: next() < 0.2 ? { kind: "forward", html: `<p><strong>---------- Forwarded message ----------</strong><br>From: a@example.com</p><p>${line()}</p>` } : null,
	};
}

const normalized = (parts: MessageParts) => ({ ...parts, body: parts.body || "<p></p>" });

test("every part survives saving and sending, in Arabic, English and both", () => {
	for (let seed = 1; seed <= 2_000; seed++) {
		const parts = randomParts(random(seed));
		const saved = partsToHtml(parts);
		assert.deepEqual(htmlToParts(saved), normalized(parts), `seed ${seed}: saved parts read back\n${saved}`);

		const sent = messageMime(saved);
		assert.deepEqual(messageMime(sent.html), sent, `seed ${seed}: sending what was sent changes nothing`);
		const back = htmlToParts(sent.html);
		assert.equal(back.greeting, parts.greeting, `seed ${seed}: greeting`);
		assert.deepEqual(back.signOff, parts.signOff, `seed ${seed}: sign-off`);
		assert.deepEqual(back.signature, parts.signature, `seed ${seed}: signature`);
		assert.equal(back.quoted?.kind, parts.quoted?.kind, `seed ${seed}: history`);
		assert.equal(partsBlankCount(back), partsBlankCount(parts), `seed ${seed}: blanks`);
		assert.equal(partsDirection(back), partsDirection(parts), `seed ${seed}: direction`);

		assert.equal(sent.html.split('data-mail-part="sign-off"').length - 1, parts.signOff ? 1 : 0, `seed ${seed}: one sign-off`);
		assert.equal(sent.html.split('data-mail-part="signature"').length - 1, parts.signature ? 1 : 0, `seed ${seed}: one signature`);
		if (parts.signOff) assert.equal(sent.text.split(parts.signOff.text).length - 1, 1, `seed ${seed}: the text twin signs off once\n${sent.text}`);
		for (const line of parts.signature?.text.split("\n").filter(Boolean) ?? []) assert.ok(sent.text.includes(line), `seed ${seed}: the text twin carries the signature`);
		if (parts.greeting) assert.ok(sent.text.startsWith(parts.greeting), `seed ${seed}: the text twin opens with the greeting`);
	}
});

test("a sent paragraph reads in its own direction and isolates runs of the other one", () => {
	const { html, text } = messageMime(partsToHtml({
		...EMPTY_PARTS,
		greeting: "أهلاً سارة،",
		body: "<p>شكراً، الرقم +20 10 3455 1333 والموقع Whispyr.</p><p></p><p>See you on Sunday.</p>",
		...signatureParts({ enabled: true, text: "Best regards,\nRawan Adel" }, "rtl"),
	}));
	assert.match(html, /<p data-mail-part="greeting" style="margin:0 0 1em" dir="rtl">/u);
	assert.match(html, /<p style="margin:0" dir="rtl">شكراً، الرقم <span data-mail-run="" dir="ltr">\+20 10 3455 1333<\/span> والموقع <span data-mail-run="" dir="ltr">Whispyr<\/span>\.<\/p>/u);
	assert.match(html, /<p style="margin:0" dir="rtl"><br><\/p><p style="margin:0" dir="ltr">See you on Sunday\.<\/p>/u, "a blank line keeps the direction above it");
	assert.match(html, /data-mail-part="sign-off"[^>]*dir="rtl">مع أطيب التحيات،<\/p>/u, "an Arabic message signs off in Arabic");
	assert.equal(text, "أهلاً سارة،\n\nشكراً، الرقم +20 10 3455 1333 والموقع Whispyr.\n\nSee you on Sunday.\n\nمع أطيب التحيات،\nRawan Adel");
});

test("a blank still to fill goes out as its label in brackets in the text twin", () => {
	const { text } = messageMime(partsToHtml({ ...EMPTY_PARTS, body: `<p>See you at <span ${OWNER_BLANK_ATTRIBUTE}="the time">the time</span>.</p>` }));
	assert.equal(text, "See you at [the time].");
});

test("a merge field in an Arabic or English sentence is filled whole in the sent HTML and its text twin", () => {
	const field = (key: string) => `<span ${MERGE_FIELD_ATTRIBUTE}="${key}">{{${key}}}</span>`;
	for (const body of [`<p>مرحباً ${field("column-2")}، كيف حال ${field("column-3")} اليوم؟</p>`, `<p>Hi ${field("column-2")}, how is ${field("column-3")}?</p>`]) {
		const { html, text } = messageMime(partsToHtml({ ...EMPTY_PARTS, body }));
		const values = { "column-2": "سارة", "column-3": "Acme & Co" };
		const filled = renderBulkTemplate(html, values, escapeHtml);
		assert.doesNotMatch(filled, /\{\{|\}\}/u, filled);
		assert.match(filled, /سارة/u);
		assert.match(filled, /Acme &amp; Co/u);
		assert.doesNotMatch(renderBulkTemplate(text, values), /\{\{|\}\}/u);
	}
	// The line reads in the writer's direction, as the composer shows it: a field's key is not the writer's words.
	assert.match(messageMime(partsToHtml({ ...EMPTY_PARTS, body: `<p>${field("name")}الخميس</p>` })).html, /<p[^>]*dir="rtl"/u);
});
