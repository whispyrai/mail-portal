import assert from "node:assert/strict";
import test from "node:test";
import { isPlainTextBody, linkPieces, plainTextToHtml, withoutViewportHeights } from "./mail-body.ts";

test("a plain-text message keeps every line, blank lines included, each with its own direction", () => {
	const html = plainTextToHtml("Hi,\nI'll send it today.\n\nزياد");
	assert.equal(html, `<div dir="auto">Hi,</div><div dir="auto">I&#39;ll send it today.</div><div><br></div><div dir="auto">زياد</div>`);
});

test("an Arabic sentence inside an English line is its own right-to-left line; a short phrase stays inline", () => {
	assert.equal(
		plainTextToHtml("Hi Nour, المسودة التانية حلوة بس ممكن نغير العنوان؟ I left the notes."),
		`<div dir="auto">Hi Nour,</div><div dir="rtl">المسودة التانية حلوة بس ممكن نغير العنوان؟</div><div dir="auto">I left the notes.</div>`,
	);
	assert.equal(plainTextToHtml("Thanks, شكرا جزيلا"), `<div dir="auto">Thanks, شكرا جزيلا</div>`);
	assert.equal(plainTextToHtml("المسودة التانية حلوة draft بس"), `<div dir="auto">المسودة التانية حلوة draft بس</div>`);
});

test("plain text is escaped, never parsed as markup", () => {
	assert.equal(plainTextToHtml("a <b> & c"), `<div dir="auto">a &lt;b&gt; &amp; c</div>`);
});

test("links written out in text open, without the sentence's closing punctuation", () => {
	assert.deepEqual(linkPieces("See https://example.com/a. Or www.x.org, or mail me@x.io!"), [
		{ text: "See " },
		{ text: "https://example.com/a", href: "https://example.com/a" },
		{ text: ". Or " },
		{ text: "www.x.org", href: "https://www.x.org" },
		{ text: ", or mail " },
		{ text: "me@x.io", href: "mailto:me@x.io" },
		{ text: "!" },
	]);
	assert.deepEqual(linkPieces("(https://en.wikipedia.org/wiki/A_(b))"), [
		{ text: "(" },
		{ text: "https://en.wikipedia.org/wiki/A_(b)", href: "https://en.wikipedia.org/wiki/A_(b)" },
		{ text: ")" },
	]);
});

test("a body is plain text only when it carries no markup", () => {
	assert.equal(isPlainTextBody("Hi,\nthanks <me@x.io>"), true);
	assert.equal(isPlainTextBody("<p>Hi</p>"), false);
	assert.equal(isPlainTextBody("Hi<br>there"), false);
});

test("viewport heights are dropped so a short message never sits in a screen-tall frame", () => {
	assert.equal(withoutViewportHeights("body{min-height:100vh;color:red}"), "body{color:red}");
	assert.equal(withoutViewportHeights("height: 100dvh; width: 50vw"), " width: 50vw");
	assert.equal(withoutViewportHeights("height: 40px"), "height: 40px");
});

test("our own older mail escaped twice is read once unescaped; real ampersands stay", async () => {
	const { withoutDoubleEscapes } = await import("../../shared/html-entities.ts");
	assert.equal(withoutDoubleEscapes("you&amp;#39;re &amp;nbsp;|&amp;nbsp; &amp;#1575; R&amp;D &amp; co"), "you&#39;re &nbsp;|&nbsp; &#1575; R&amp;D &amp; co");
});
