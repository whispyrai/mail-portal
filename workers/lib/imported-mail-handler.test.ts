import assert from "node:assert/strict";
import test from "node:test";
import { signedByTeammate } from "./imported-mail-handler.ts";

test("an imported shared reply can be credited from an unambiguous sign-off", () => {
	assert.equal(signedByTeammate("<div>Could you share your budget?</div><div>Thanks,</div><div>Hesham</div>", ["hesham", "Ibrahem"]), "Hesham");
	assert.equal(signedByTeammate("Could you share your budget?\nHesham\nWiserChat", ["hesham", "Ibrahem"], ["contact", "wiserchat"]), "Hesham");
});

test("participants in the body and signatures in quoted mail are not credits", () => {
	assert.equal(signedByTeammate("Hesham will help you.\n\nOn Monday Sana wrote:\nHesham", ["hesham"]), null);
	assert.equal(signedByTeammate("Best,\nAhmed", ["Ahmed Omar", "Ahmed Hassan"]), null);
});
