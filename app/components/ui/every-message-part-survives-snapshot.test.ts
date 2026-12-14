import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { messageMime, partsToHtml, EMPTY_PARTS } from "../../../shared/message-parts.ts";
import { BidiText } from "./BidiText.ts";

// How text of either direction is drawn, over a synthetic corpus (no real mail): subjects, names, rows, Brief lines,
// signatures. The same rule draws the composer and the sent mail, so the last test holds them to the same answer.

const line = (text: string) => renderToStaticMarkup(createElement(BidiText, { text }));
const block = (text: string) => renderToStaticMarkup(createElement(BidiText, { text, block: true }));

test("a subject keeps its Re: and its colon, and reads in the direction of its words", () => {
	assert.equal(line("Re: متابعة عرض Whispyr"), '<bdi dir="rtl"><bdi dir="ltr">Re:</bdi> متابعة عرض <bdi dir="ltr">Whispyr</bdi></bdi>');
	assert.equal(line("رد: Pricing for Q1"), '<bdi dir="ltr"><bdi dir="rtl">رد:</bdi> Pricing for Q1</bdi>');
	assert.equal(line("Fwd: Re: عرض السعر"), '<bdi dir="rtl"><bdi dir="ltr">Fwd: Re:</bdi> عرض السعر</bdi>');
	assert.equal(line("Re: Budget: next steps"), '<bdi dir="ltr"><bdi dir="ltr">Re:</bdi> Budget: next steps</bdi>');
});

test("a name stays in the script its person writes it in, with its punctuation on the right side", () => {
	assert.equal(line("أهلاً Ismail،"), '<bdi dir="rtl">أهلاً <bdi dir="ltr">Ismail</bdi>،</bdi>');
	assert.equal(line("Hello أحمد,"), '<bdi dir="ltr">Hello <bdi dir="rtl">أحمد</bdi>,</bdi>');
	assert.equal(line("Offer عرض 2026 الجديد for Q1"), '<bdi dir="ltr">Offer <bdi dir="rtl">عرض 2026 الجديد</bdi> for Q1</bdi>');
});

test("addresses, phone numbers and figures keep their order inside Arabic", () => {
	assert.equal(
		line("راسلني على sara@marquista.co أو +20 100 555 1234 قبل 15:30"),
		'<bdi dir="rtl">راسلني على <bdi dir="ltr">sara@marquista.co</bdi> أو <bdi dir="ltr">+20 100 555 1234</bdi> قبل <bdi dir="ltr">15:30</bdi></bdi>',
	);
	assert.equal(line("النمو 80%"), '<bdi dir="rtl">النمو <bdi dir="ltr">80%</bdi></bdi>');
	assert.equal(line("+20 10 3455 1333"), '<bdi dir="ltr">+20 10 3455 1333</bdi>');
	assert.equal(line("Call me on +20 10 3455 1333 tomorrow"), '<bdi dir="ltr">Call me on +20 10 3455 1333 tomorrow</bdi>');
	assert.equal(line("صباح الخير"), '<bdi dir="rtl">صباح الخير</bdi>');
});

test("each paragraph reads in its own direction; a line with no words keeps the one above it", () => {
	assert.equal(
		block("Hi Sara,\n\nThe price is EGP 1,200.\nشكراً جزيلاً\n\nRawan"),
		'<div><span dir="ltr" class="block">Hi Sara,</span><span dir="ltr" class="block"><br/></span><span dir="ltr" class="block">The price is EGP 1,200.</span>' +
			'<span dir="rtl" class="block">شكراً جزيلاً</span><span dir="rtl" class="block"><br/></span><span dir="ltr" class="block">Rawan</span></div>',
	);
	assert.equal(
		block("فريق وايزر شات\n+20 10 0000 0000\n\nشكراً"),
		'<div><span dir="rtl" class="block">فريق وايزر شات</span><span dir="rtl" class="block"><bdi dir="ltr">+20 10 0000 0000</bdi></span>' +
			'<span dir="rtl" class="block"><br/></span><span dir="rtl" class="block">شكراً</span></div>',
	);
});

test("the sent mail draws each paragraph and run as the component does", () => {
	const corpus = ["أهلاً Ismail،", "شكراً، الرقم +20 10 3455 1333 والموقع Whispyr.", "Offer عرض 2026 الجديد for Q1", "See you on Sunday."];
	const { html } = messageMime(partsToHtml({ ...EMPTY_PARTS, body: corpus.map((text) => `<p>${text}</p>`).join("") }));
	const sentParagraphs = [...html.matchAll(/<p style="margin:0" dir="(ltr|rtl)">([\s\S]*?)<\/p>/gu)]
		.map(([, dir, inner]) => `<bdi dir="${dir}">${inner!.replace(/<span data-mail-run="" dir="(ltr|rtl)">([^<]*)<\/span>/gu, '<bdi dir="$1">$2</bdi>')}</bdi>`);
	assert.deepEqual(sentParagraphs, corpus.map(line));
});
