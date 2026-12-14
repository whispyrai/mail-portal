import { Folders } from "../../../shared/folders.ts";
import { storedMail } from "./writing-fixture.test.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { isReplyableDraftMail } from "./replyable-mail.ts";

const person = storedMail({ id: "one", sender: "prospect@example.com", recipient: "owner@our.example", subject: "Demo", body: "Can we discuss the CRM?" });

test("only external people pass the draft gate", () => {
	assert.equal(isReplyableDraftMail(person, person.recipient), true);
	assert.equal(isReplyableDraftMail({ ...person, sender: "teammate@our.example" }, person.recipient), false);
	for (const folderId of [Folders.JUNK, Folders.TRASH]) {
		assert.equal(isReplyableDraftMail({ ...person, folderId }), false, folderId);
	}
	for (const [key, value] of [
		["Content-Type", 'text/calendar; method="REQUEST"'], ["X-Google-Calendar-Notification", "Invitation"],
		["List-Unsubscribe", "<mailto:leave@example.com>"], ["List-Id", "a-list"], ["Precedence", " BULK "],
		["Auto-Submitted", "auto-replied"], ["Reply-To", "No Reply <no-reply@example.com>"],
	]) {
		assert.equal(isReplyableDraftMail(storedMail({ ...person, rawHeaders: JSON.stringify([{ key, value }]) })), false, key);
	}
	assert.equal(isReplyableDraftMail(storedMail({ ...person, subject: "Your sign-in code" })), false);
});

test("the Whispyr notification sender is excluded even when the reminder lacks automation headers", () => {
	const notification = { ...person, sender: "hello@whispyrai.com", subject: "Reminder: Follow up call" };
	assert.equal(isReplyableDraftMail(storedMail({ ...notification, senderName: "Whispyr AI" })), false);
	assert.equal(isReplyableDraftMail(storedMail({ ...notification, sender: "Whispyr AI <hello@whispyrai.com>" })), false);
	assert.equal(isReplyableDraftMail(storedMail({ ...notification, senderName: "Anna from Support" })), true);
});
