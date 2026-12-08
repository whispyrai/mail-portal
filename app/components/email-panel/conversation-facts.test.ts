import assert from "node:assert/strict";
import test from "node:test";
import { firstName, needsTranslation, presenceLines } from "./conversation-facts.ts";

test("Arabic, French and other non-English mail offers Translate; English and short mail does not", () => {
	assert.equal(needsTranslation("السلام عليكم، عايز شاليه في الساحل الشمالي غرفتين، استلام ٢٠٢٧"), true);
	assert.equal(needsTranslation("Bonjour, nous voulons visiter l'appartement demain matin avec notre famille."), true);
	assert.equal(needsTranslation("Hi Hesham, thanks for the call. Please send the contract and we will sign it this week."), false);
	assert.equal(needsTranslation("OK شكرا"), false);
	assert.equal(needsTranslation("Thanks! Call me on 01000595400 بعد الضهر"), false);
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
