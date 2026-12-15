import assert from "node:assert/strict";
import test from "node:test";
import { firstName, needsTranslation, readerLanguage, teammateLines } from "./conversation-facts.ts";

test("Translate is offered on mail in a language other than the reader's; short mail never", () => {
	const arabic = "السلام عليكم، عايز شاليه في الساحل الشمالي غرفتين، استلام ٢٠٢٧";
	const english = "Hi Hesham, thanks for the call. Please send the contract and we will sign it this week.";
	const french = "Bonjour, nous voulons visiter l'appartement demain matin avec notre famille.";
	assert.equal(needsTranslation(arabic, "en"), true);
	assert.equal(needsTranslation(arabic, "ar"), false);
	assert.equal(needsTranslation(english, "en"), false);
	assert.equal(needsTranslation(english, "ar"), true);
	assert.equal(needsTranslation(french, "en"), true);
	assert.equal(needsTranslation(french, "ar"), true);
	assert.equal(needsTranslation("OK شكرا", "en"), false);
	assert.equal(needsTranslation("Thanks! Call me on 01000595400 بعد الضهر", "en"), false);
});

test("the reader's language is the first of Arabic or English their browser asks for", () => {
	assert.equal(readerLanguage(["ar-EG", "en-US"]), "ar");
	assert.equal(readerLanguage(["fr-FR", "en-GB", "ar"]), "en");
	assert.equal(readerLanguage(["de-DE"]), "en");
});

test("a handler's first name comes from the attributed sender name or the address", () => {
	assert.equal(firstName("Youssef Tarek | WiserChat"), "Youssef");
	assert.equal(firstName("\"Salma Nabil\" via Hello"), "Salma");
	assert.equal(firstName("salma.nabil@wiserchat.ai"), "Salma");
});

test("teammates read one line each: what they did (a draft, a reply, when they opened it), then who is here now, writing before reading", () => {
	const lines = teammateLines(
		[
			{ userId: "1", email: "youssef.tarek@wiserchat.ai", conversationId: "c", state: "viewing" },
			{ userId: "2", email: "salma.nabil@wiserchat.ai", conversationId: "c", state: "replying" },
			{ userId: "2", email: "Salma.Nabil@wiserchat.ai", conversationId: "c", state: "viewing" },
		],
		[
			{ conversationId: "c", email: "salma.nabil@wiserchat.ai", name: "Salma Nabil", kind: "opened", at: "2026-12-12T09:00:00.000Z" },
			{ conversationId: "c", email: "ibrahem@wiserchat.ai", name: "Ibrahem", kind: "opened", at: "2026-12-12T08:50:00.000Z" },
			{ conversationId: "c", email: "hesham@wiserchat.ai", name: "Hesham", kind: "draft", at: "2026-12-12T08:00:00.000Z" },
			{ conversationId: "c", email: "mona@wiserchat.ai", name: "Mona", kind: "opened", at: "2026-12-12T09:10:00.000Z" },
			{ conversationId: "c", email: "mona@wiserchat.ai", name: "Mona", kind: "replied", at: "2026-12-12T09:05:00.000Z" },
		],
		firstName,
	);
	assert.deepEqual(lines.map((line) => line.text), ["Hesham has a draft", "Mona replied", "Ibrahem opened this", "Salma is writing a reply", "Youssef is reading this"]);
	assert.equal(lines[1]?.at?.toISOString(), "2026-12-12T09:05:00.000Z");
	assert.equal(lines[2]?.at?.toISOString(), "2026-12-12T08:50:00.000Z");
});
