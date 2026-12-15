import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
	filterRecipientSuggestions,
	mergeRecipients,
	nextRecipientComboboxAction,
	serializeRecipients,
} from "../lib/recipient-input.ts";
import { parseRecipientText } from "../../shared/recipient-addresses.ts";
import { recipientSuggestionKeys } from "../queries/recipient-suggestions.ts";

const compose = readFileSync(
	new URL("./ComposeEmail.tsx", import.meta.url),
	"utf8",
);
const composeForm = readFileSync(
	new URL("../hooks/useComposeForm.ts", import.meta.url),
	"utf8",
);
const richTextEditor = readFileSync(
	new URL("./RichTextEditor.tsx", import.meta.url),
	"utf8",
);

test("external editor updates leave recipient and subject focus where the writer put it", () => {
	const update = richTextEditor.slice(richTextEditor.indexOf("export function replaceEditorBody"), richTextEditor.indexOf("export default function RichTextEditor"));
	assert.match(update, /setContent\(html, \{ emitUpdate: false/);
	assert.match(update, /tr\.setSelection\(selection\)/);
	assert.doesNotMatch(update, /\.focus\(/);
});

test("compose recipient behavior preserves free-form input and isolates mailbox sessions", () => {
	const recipients = {
		to: "First Person <first@example.com>, ali",
		cc: "copy@example.com",
		bcc: "blind@example.com",
	};
	const suggestions = filterRecipientSuggestions(
		[
			{ address: "team-a@example.com", sentCount: 4, receivedCount: 1, lastSentAt: null, lastReceivedAt: null },
			{ address: "copy@example.com", sentCount: 3, receivedCount: 1, lastSentAt: null, lastReceivedAt: null },
			{ address: "alice@example.com", sentCount: 2, receivedCount: 0, lastSentAt: null, lastReceivedAt: null },
		],
		{ ...recipients, mailboxAddress: "team-a@example.com" },
	);
	assert.deepEqual(suggestions.map(({ address }) => address), ["alice@example.com"]);
	// Accepting a suggestion adds it as one more recipient of the field.
	assert.equal(
		serializeRecipients(
			mergeRecipients(parseRecipientText(recipients.to), ["alice@example.com"]),
		),
		"first@example.com, ali, alice@example.com",
	);
	assert.deepEqual(nextRecipientComboboxAction("Tab", 0, 1, true), {
		kind: "accept",
		index: 0,
	});
	assert.deepEqual(nextRecipientComboboxAction("Escape", -1, 0, true), {
		kind: "close",
	});
	assert.deepEqual(nextRecipientComboboxAction("Escape", -1, 0, false), {
		kind: "ignored",
	});
	assert.notDeepEqual(
		recipientSuggestionKeys.list("team-a@example.com", "ali", 10),
		recipientSuggestionKeys.list("team-b@example.com", "ali", 10),
	);
});

test("Reply-All self exclusion uses the pinned origin before mailbox settings hydrate", () => {
	assert.match(
		composeForm,
		/buildInitialComposeFields\(\{[\s\S]*?composeOptions,[\s\S]*?mailboxEmail: composeMailboxId,[\s\S]*?signature: signature\.signatureRef\.current/,
	);
	assert.doesNotMatch(
		composeForm,
		/mailboxEmail: currentMailbox\?\.email/,
	);
});
