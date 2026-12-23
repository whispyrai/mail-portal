import assert from "node:assert/strict";
import test from "node:test";
import { newMailToast } from "./new-mail-toasts.ts";

const mail = (message: string, sender: string, subject: string | null = "Hello") => ({ message, sender, subject });
const nobody = () => false;
/** What the toast reads, without the marks that keep each name in its own direction. */
const reads = (...input: Parameters<typeof newMailToast>) => {
	const toast = newMailToast(...input);
	return toast && [toast.title, ...toast.description.replace(/[\u2068\u2069]/gu, "").split("\n")];
};

test("one mail is told by its sender, its mailbox and its subject, and never twice", () => {
	const told = new Set<string>();
	assert.deepEqual(reads({ "me@example.com": [mail("1", "GitHub", "Your code is 123456")] }, nobody, told), ["New email from GitHub", "To me@example.com", "Your code is 123456"]);
	assert.equal(reads({ "me@example.com": [mail("1", "GitHub")] }, nobody, told), null);
	assert.deepEqual(reads({ "me@example.com": [mail("2", "Aley", null)] }, nobody, told), ["New email from Aley", "To me@example.com", "No subject"]);
});

test("mail that arrives together is one toast: how many, to which mailboxes and from whom, each named once", () => {
	const mine = [mail("1", "GitHub"), mail("2", "كريم السيد"), mail("3", "GitHub")];
	assert.deepEqual(reads({ "me@example.com": mine }, nobody, new Set()), ["3 new emails", "To me@example.com", "From GitHub and كريم السيد"]);
	assert.deepEqual(reads({ "me@example.com": mine, "sales@example.com": [mail("4", "Stripe"), mail("5", "Aley")], "seo@example.com": [mail("6", "Omar")] }, nobody, new Set()),
		["6 new emails", "To me, sales and 1 more", "From GitHub, كريم السيد and 3 more"]);
});

test("a message in two mailboxes is one mail that names both, also when the second copy arrives later", () => {
	const told = new Set<string>();
	assert.deepEqual(reads({ "me@example.com": [mail("1", "Aley")], "sales@example.com": [mail("1", "Aley")] }, nobody, told), ["New email from Aley", "To me and sales", "Hello"]);
	assert.equal(reads({ "seo@example.com": [mail("1", "Aley")] }, nobody, told), null);
});

test("a mailbox the browser notification covers has no toast, for the message in every mailbox it reached", () => {
	const covered = (mailboxId: string) => mailboxId === "sales@example.com";
	assert.deepEqual(reads({ "me@example.com": [mail("1", "Aley"), mail("2", "Omar")], "sales@example.com": [mail("1", "Aley")] }, covered, new Set()), ["New email from Omar", "To me@example.com", "Hello"]);
});
