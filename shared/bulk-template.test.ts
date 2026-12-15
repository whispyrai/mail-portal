import assert from "node:assert/strict";
import test from "node:test";
import { renderBulkTemplate } from "./bulk-template.ts";

const escape = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;");

test("a recipient's first line takes its own paragraph, escaped", () => {
	assert.equal(
		renderBulkTemplate('<p>Hi Sara,</p><p dir="auto">{{first_line}}</p><p>Body</p>', { first_line: "Good to see Q&A <live>." }, escape),
		'<p>Hi Sara,</p><p dir="auto">Good to see Q&amp;A &lt;live>.</p><p>Body</p>',
	);
});

test("a recipient without a first line reads the message with no gap", () => {
	assert.equal(renderBulkTemplate("<p>Hi,</p><p>{{first_line}}</p><p>Body</p>", { first_line: "" }, escape), "<p>Hi,</p><p>Body</p>");
	assert.equal(renderBulkTemplate("Hi,\n\n{{first_line}}\n\nBody", { first_line: " " }), "Hi,\n\nBody");
	assert.equal(renderBulkTemplate("Hi,\n\n{{first_line}}\n\nBody", { first_line: "Saw the launch." }), "Hi,\n\nSaw the launch.\n\nBody");
});

test("a field inside a sentence is filled in place, empty or not", () => {
	assert.equal(renderBulkTemplate("<p>Hi {{name}},</p>", { name: "" }, escape), "<p>Hi ,</p>");
	assert.equal(renderBulkTemplate("Hello {{email}}", { email: "a@b.co" }), "Hello a@b.co");
});

test("a field written as its typed node is filled in place as the person's words, and its paragraph drops out when empty", () => {
	const field = (key: string) => `<span data-mail-field="${key}" data-mail-field-label="X">{{${key}}}</span>`;
	assert.equal(renderBulkTemplate(`<p>Hi ${field("name")},</p>`, { name: "Sara" }, escape), "<p>Hi Sara,</p>");
	assert.equal(renderBulkTemplate(`<p>Hi,</p><p style="margin:0">${field("first_line")}</p><p style="margin:0"><br></p><p>Body</p>`, { first_line: "" }, escape), "<p>Hi,</p><p>Body</p>");
});
