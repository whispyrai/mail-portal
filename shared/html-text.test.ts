import assert from "node:assert/strict";
import test from "node:test";
import { htmlToSnippet, htmlToText } from "./html-text.ts";

test("a snippet is the words a reader sees: no head, style, comments or entities", () => {
	const html = `<html><head><meta charset="utf-8"><title>Offer</title><style>.a{color:red}</style></head>
		<body><!--[if mso]>x<![endif]--><p>We&#39;re&nbsp;ready &rsaquo; caf&eacute;</p></body></html>`;
	assert.equal(htmlToSnippet(html), "We're ready › café");
});

test("a body cut mid-stylesheet or mid-tag leaves no CSS or markup behind", () => {
	assert.equal(htmlToSnippet(`p{margin:0} .x{color:red}</style></head><body>Hello`), "Hello");
	assert.equal(htmlToSnippet(`ft" style="color:red">Hello <a href="x`), "Hello");
});

test("invisible preheader padding never reaches the snippet", () => {
	assert.equal(htmlToSnippet("Sale‌͏‌͏­ now"), "Sale now");
});

test("a snippet is cut on length with an ellipsis", () => {
	assert.equal(htmlToSnippet("one two three", 7), "one tw…");
});

test("text keeps one line per block and at most one blank line", () => {
	assert.equal(htmlToText("<p>مرحبا</p><p></p><p></p><div>Thanks,<br>Zeyad</div>"), "مرحبا\n\nThanks,\nZeyad");
});

test("a long body is cut at a whole character however far its text runs", () => {
	const line = `${"😀".repeat(5)}${"word ".repeat(400)}`;
	assert.equal(htmlToSnippet(`<p>${line}</p>`, 8), "😀😀😀😀😀wo…");
	assert.equal(htmlToSnippet("<p>😀😀😀</p>", 3), "😀😀😀");
});
