import assert from "node:assert/strict";
import test from "node:test";
import { firstName, needsTranslation, presenceLines, readerLanguage } from "./conversation-facts.ts";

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

test("presence puts whoever is replying first and names each teammate once", () => {
	const lines = presenceLines(
		[
			{ userId: "1", email: "youssef.tarek@wiserchat.ai", conversationId: "c", state: "viewing" },
			{ userId: "2", email: "salma.nabil@wiserchat.ai", conversationId: "c", state: "replying" },
			{ userId: "2", email: "Salma.Nabil@wiserchat.ai", conversationId: "c", state: "viewing" },
		],
		firstName,
	);
	assert.deepEqual(lines, ["Salma is replying now", "Youssef is reading this now"]);
});
