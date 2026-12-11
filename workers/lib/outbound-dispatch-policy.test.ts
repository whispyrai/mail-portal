import assert from "node:assert/strict";
import test from "node:test";
import {
	cancellationRecoveryPending,
	CANCELLED_OUTBOUND_FOLDER_ID,
	planCancelledOutboundRecovery,
} from "./outbound-dispatch-policy.ts";

test("cancelling an unsaved composition recovers its immutable snapshot as a draft", () => {
	assert.deepEqual(
		planCancelledOutboundRecovery({ sourceDraftEquivalent: false }),
		{
			folderId: CANCELLED_OUTBOUND_FOLDER_ID,
			createRecoveredDraft: true,
			deleteSnapshotAttachments: false,
		},
	);
});

test("cancelling a send linked to an existing draft retains that draft and retires duplicate attachment copies", () => {
	assert.deepEqual(
		planCancelledOutboundRecovery({ sourceDraftEquivalent: true }),
		{
			folderId: CANCELLED_OUTBOUND_FOLDER_ID,
			createRecoveredDraft: false,
			deleteSnapshotAttachments: true,
		},
	);
});

test("cancelling a draft-backed send also recovers the snapshot when current draft content diverged", () => {
	assert.deepEqual(
		planCancelledOutboundRecovery({ sourceDraftEquivalent: false }),
		{
			folderId: CANCELLED_OUTBOUND_FOLDER_ID,
			createRecoveredDraft: true,
			deleteSnapshotAttachments: false,
		},
	);
});

test("the retired snapshot folder is the durable cancellation recovery marker", () => {
	assert.equal(cancellationRecoveryPending("cancelled", "outbox"), true);
	assert.equal(
		cancellationRecoveryPending("cancelled", CANCELLED_OUTBOUND_FOLDER_ID),
		false,
	);
	assert.equal(cancellationRecoveryPending("queued", "outbox"), false);
});
